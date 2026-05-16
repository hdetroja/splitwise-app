import cors from "cors";
import express from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";

const prisma = new PrismaClient();
const app = express();
const port = Number(process.env.PORT || 4000);

const SUPPORTED_CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "CAD", "AUD", "SGD", "JPY"] as const;
type CurrencyCode = typeof SUPPORTED_CURRENCIES[number];

const currencySchema = z
  .string()
  .transform((value) => value.toUpperCase())
  .refine((value): value is CurrencyCode => SUPPORTED_CURRENCIES.includes(value as CurrencyCode), {
    message: "Unsupported currency"
  });

app.use(cors());
app.use(express.json());

const createUserSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(6).optional().default("demo123")
});

const createGroupSchema = z.object({
  name: z.string().min(1),
  memberIds: z.array(z.number().int().positive()).min(1),
  currency: currencySchema.default("USD")
});

const createExpenseSchema = z.object({
  description: z.string().min(1),
  amount: z.number().positive(),
  paidById: z.number().int().positive(),
  currency: currencySchema.optional(),
  type: z.enum(["expense", "refund"]).default("expense"),
  linkedExpenseId: z.number().int().positive().optional(),
  // Optional multi-payer: if omitted, paidById pays the full amount
  payers: z.array(
    z.object({
      userId: z.number().int().positive(),
      amount: z.number().positive()
    })
  ).optional(),
  splits: z.array(
    z.object({
      userId: z.number().int().positive(),
      amount: z.number().nonnegative()
    })
  ).min(1)
});

class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function asyncRoute(
  handler: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<unknown>
) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function ensureValidExpenseTotals(
  amount: number,
  splits: Array<{ userId: number; amount: number }>,
  payers?: Array<{ userId: number; amount: number }>
) {
  const splitTotal = splits.reduce((sum, split) => sum + split.amount, 0);
  if (Math.abs(splitTotal - amount) > 0.01) {
    throw new ApiError(400, "INVALID_SPLITS", "Split amounts must add up to total amount", {
      amount,
      splitTotal
    });
  }

  if (payers && payers.length > 0) {
    const payerTotal = payers.reduce((sum, payer) => sum + payer.amount, 0);
    if (Math.abs(payerTotal - amount) > 0.01) {
      throw new ApiError(400, "INVALID_PAYERS", "Payer amounts must add up to total expense amount", {
        amount,
        payerTotal
      });
    }
  }
}

function isPrismaKnownRequestError(err: unknown): err is { code: string; meta?: unknown } {
  return typeof err === "object" && err !== null && "code" in err && typeof (err as { code: unknown }).code === "string";
}

function ensureUsersAreAllowed(
  allowedUserIds: number[],
  paidById: number,
  splits: Array<{ userId: number; amount: number }>,
  payers?: Array<{ userId: number; amount: number }>
) {
  const allowedUserIdSet = new Set(allowedUserIds);
  const invalidIds = new Set<number>();

  if (!allowedUserIdSet.has(paidById)) {
    invalidIds.add(paidById);
  }

  for (const split of splits) {
    if (!allowedUserIdSet.has(split.userId)) {
      invalidIds.add(split.userId);
    }
  }

  for (const payer of payers ?? []) {
    if (!allowedUserIdSet.has(payer.userId)) {
      invalidIds.add(payer.userId);
    }
  }

  if (invalidIds.size > 0) {
    throw new ApiError(400, "INVALID_USERS", "Expense contains users that are not allowed for this expense", {
      invalidUserIds: [...invalidIds],
      allowedUserIds
    });
  }
}

async function ensureUsersExist(userIds: number[]) {
  const uniqueUserIds = [...new Set(userIds)];
  const users = await prisma.user.findMany({
    where: { id: { in: uniqueUserIds } },
    select: { id: true }
  });
  const foundIds = new Set(users.map((user: { id: number }) => user.id));
  const missingUserIds = uniqueUserIds.filter((userId) => !foundIds.has(userId));

  if (missingUserIds.length > 0) {
    throw new ApiError(404, "USERS_NOT_FOUND", "One or more users do not exist", { missingUserIds });
  }
}

async function ensureLinkedExpenseExists(linkedExpenseId: number | undefined, groupId?: number | null) {
  if (!linkedExpenseId) {
    return;
  }

  const linkedExpense = await prisma.expense.findFirst({
    where: { id: linkedExpenseId, groupId: groupId ?? null },
    select: { id: true }
  });

  if (!linkedExpense) {
    throw new ApiError(404, "LINKED_EXPENSE_NOT_FOUND", "Linked refund expense was not found", {
      linkedExpenseId,
      groupId: groupId ?? null
    });
  }
}

function balancesFromExpenses(memberIds: number[], expenses: Array<{
  amount: number;
  paidById: number;
  type?: string;
  payers?: Array<{ userId: number; amount: number }>;
  splits: Array<{ userId: number; amount: number }>;
}>) {
  const ledger = new Map<number, number>(memberIds.map((id) => [id, 0]));

  for (const expense of expenses) {
    const sign = expense.type === "refund" ? -1 : 1;

    // Credit each payer for what they paid
    if (expense.payers && expense.payers.length > 0) {
      for (const payer of expense.payers) {
        ledger.set(payer.userId, (ledger.get(payer.userId) ?? 0) + sign * payer.amount);
      }
    } else {
      // Single payer fallback
      ledger.set(expense.paidById, (ledger.get(expense.paidById) ?? 0) + sign * expense.amount);
    }

    // Debit each member for their split share
    for (const split of expense.splits) {
      ledger.set(split.userId, (ledger.get(split.userId) ?? 0) - sign * split.amount);
    }
  }

  return [...ledger.entries()].map(([userId, net]) => ({ userId, net: Number(net.toFixed(2)) }));
}

function settlementsFromBalances(
  balances: Array<{ userId: number; net: number }>,
  usersById: Map<number, string>
) {
  const creditors = balances
    .filter((b) => b.net > 0.01)
    .map((b) => ({ userId: b.userId, amount: b.net }))
    .sort((a, b) => b.amount - a.amount);

  const debtors = balances
    .filter((b) => b.net < -0.01)
    .map((b) => ({ userId: b.userId, amount: Math.abs(b.net) }))
    .sort((a, b) => b.amount - a.amount);

  const settlements: Array<{ fromUserId: number; fromName: string; toUserId: number; toName: string; amount: number }> = [];

  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const debtor = debtors[i];
    const creditor = creditors[j];
    const amount = Number(Math.min(debtor.amount, creditor.amount).toFixed(2));

    if (amount > 0) {
      settlements.push({
        fromUserId: debtor.userId,
        fromName: usersById.get(debtor.userId) ?? `User ${debtor.userId}`,
        toUserId: creditor.userId,
        toName: usersById.get(creditor.userId) ?? `User ${creditor.userId}`,
        amount
      });
    }

    debtor.amount = Number((debtor.amount - amount).toFixed(2));
    creditor.amount = Number((creditor.amount - amount).toFixed(2));

    if (debtor.amount <= 0.01) i += 1;
    if (creditor.amount <= 0.01) j += 1;
  }

  return settlements;
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/currencies", (_req, res) => {
  res.json(SUPPORTED_CURRENCIES);
});

app.get("/api/users", async (_req, res) => {
  const users = await prisma.user.findMany({
    orderBy: { id: "asc" },
    select: { id: true, name: true, email: true }
  });
  res.json(users);
});

app.post("/api/users", async (req, res) => {
  const parsed = createUserSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const user = await prisma.user.create({
    data: {
      name: parsed.data.name,
      email: parsed.data.email,
      passwordHash: parsed.data.password
    },
    select: { id: true, name: true, email: true }
  });

  return res.status(201).json(user);
});

app.get("/api/groups", async (_req, res) => {
  const groups = await prisma.group.findMany({
    include: {
      members: {
        include: {
          user: {
            select: { id: true, name: true, email: true }
          }
        }
      }
    },
    orderBy: { id: "asc" }
  });

  type GroupView = {
    id: number;
    name: string;
    currency: string;
    members: Array<{ user: { id: number; name: string; email: string } }>;
  };

  res.json(
    (groups as GroupView[]).map((group) => ({
      id: group.id,
      name: group.name,
      currency: group.currency,
      members: group.members.map((m: GroupView["members"][number]) => m.user)
    }))
  );
});

app.post("/api/groups", async (req, res) => {
  const parsed = createGroupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const group = await prisma.group.create({ data: { name: parsed.data.name, currency: parsed.data.currency } });

  await prisma.groupMember.createMany({
    data: parsed.data.memberIds.map((userId) => ({ userId, groupId: group.id }))
  });

  const created = await prisma.group.findUnique({
    where: { id: group.id },
    include: { members: { include: { user: { select: { id: true, name: true, email: true } } } } }
  });

  type CreatedGroupView = {
    id: number;
    name: string;
    currency: string;
    members: Array<{ user: { id: number; name: string; email: string } }>;
  };

  return res.status(201).json({
    id: created!.id,
    name: created!.name,
    currency: created!.currency,
    members: (created as CreatedGroupView).members.map((m: CreatedGroupView["members"][number]) => m.user)
  });
});

app.post("/api/groups/:groupId/expenses", asyncRoute(async (req, res) => {
  const groupId = Number(req.params.groupId);
  const parsed = createExpenseSchema.safeParse(req.body);
  if (!Number.isInteger(groupId) || groupId < 1) {
    throw new ApiError(400, "INVALID_GROUP_ID", "Invalid group id");
  }
  if (!parsed.success) {
    throw new ApiError(400, "INVALID_EXPENSE_PAYLOAD", "Expense payload is invalid", parsed.error.flatten());
  }

  ensureValidExpenseTotals(parsed.data.amount, parsed.data.splits, parsed.data.payers);

  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: {
      currency: true,
      members: { select: { userId: true } }
    }
  });

  if (!group) {
    throw new ApiError(404, "GROUP_NOT_FOUND", "Group not found");
  }

  const effectiveCurrency = parsed.data.currency ?? group.currency;
  const allowedUserIds = group.members.map((member: { userId: number }) => member.userId);

  ensureUsersAreAllowed(allowedUserIds, parsed.data.paidById, parsed.data.splits, parsed.data.payers);
  await ensureUsersExist([
    parsed.data.paidById,
    ...parsed.data.splits.map((split) => split.userId),
    ...(parsed.data.payers ?? []).map((payer) => payer.userId)
  ]);
  await ensureLinkedExpenseExists(parsed.data.linkedExpenseId, groupId);

  const expense = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const createdExpense = await tx.expense.create({
      data: {
        groupId,
        paidById: parsed.data.paidById,
        description: parsed.data.description,
        amount: parsed.data.amount,
        currency: effectiveCurrency,
        type: parsed.data.type,
        linkedExpenseId: parsed.data.linkedExpenseId ?? null,
        splits: {
          createMany: {
            data: parsed.data.splits
          }
        }
      }
    });

    if (parsed.data.payers && parsed.data.payers.length > 0) {
      await tx.expensePayer.createMany({
        data: parsed.data.payers.map((payer) => ({
          expenseId: createdExpense.id,
          userId: payer.userId,
          amount: payer.amount
        }))
      });
    }

    return tx.expense.findUniqueOrThrow({
      where: { id: createdExpense.id },
      include: {
        paidBy: { select: { id: true, name: true } },
        splits: { include: { user: { select: { id: true, name: true } } } },
        payers: { include: { user: { select: { id: true, name: true } } } },
        group: { select: { currency: true } }
      }
    });
  });

  return res.status(201).json(expense);
}));

app.get("/api/groups/:groupId/expenses", async (req, res) => {
  const groupId = Number(req.params.groupId);
  if (!Number.isInteger(groupId) || groupId < 1) {
    return res.status(400).json({ error: "Invalid group id" });
  }

  const expenses = await prisma.expense.findMany({
    where: { groupId },
    include: {
      paidBy: { select: { id: true, name: true } },
      splits: { include: { user: { select: { id: true, name: true } } } },
      payers: { include: { user: { select: { id: true, name: true } } } }
    },
    orderBy: { createdAt: "desc" },
    take: 50
  });

  type ExpenseView = {
    id: number;
    description: string;
    amount: number;
    currency: string;
    type: string;
    linkedExpenseId: number | null;
    createdAt: Date;
    paidBy: { id: number; name: string };
    splits: Array<{ userId: number; amount: number; user: { id: number; name: string } }>;
    payers: Array<{ userId: number; amount: number; user: { id: number; name: string } }>;
  };

  return res.json(
    (expenses as ExpenseView[]).map((expense) => ({
      id: expense.id,
      description: expense.description,
      amount: expense.amount,
      currency: expense.currency,
      type: expense.type,
      linkedExpenseId: expense.linkedExpenseId,
      createdAt: expense.createdAt,
      paidBy: expense.paidBy,
      splits: expense.splits.map((split: ExpenseView["splits"][number]) => ({
        userId: split.userId,
        name: split.user.name,
        amount: split.amount
      })),
      payers: expense.payers.map((p: ExpenseView["payers"][number]) => ({
        userId: p.userId,
        name: p.user.name,
        amount: p.amount
      }))
    }))
  );
});

app.get("/api/groups/:groupId/balances", async (req, res) => {
  const groupId = Number(req.params.groupId);
  if (!Number.isInteger(groupId) || groupId < 1) {
    return res.status(400).json({ error: "Invalid group id" });
  }

  const group = await prisma.group.findUnique({
    where: { id: groupId },
    include: {
      members: {
        include: {
          user: {
            select: { id: true, name: true }
          }
        }
      },
      expenses: {
        select: {
          amount: true,
          paidById: true,
          currency: true,
          type: true,
          splits: {
            select: { userId: true, amount: true }
          },
          payers: {
            select: { userId: true, amount: true }
          }
        }
      }
    }
  });

  if (!group) {
    return res.status(404).json({ error: "Group not found" });
  }

  type GroupBalanceView = {
    members: Array<{ user: { id: number; name: string } }>;
  };

  const typedGroup = group as typeof group & GroupBalanceView;
  const memberIds = typedGroup.members.map((m: GroupBalanceView["members"][number]) => m.user.id);
  const usersById = new Map<number, string>(
    typedGroup.members.map((m: GroupBalanceView["members"][number]) => [m.user.id, m.user.name])
  );

  const expensesByCurrency = new Map<string, typeof group.expenses>();
  for (const expense of group.expenses) {
    const list = expensesByCurrency.get(expense.currency) ?? [];
    list.push(expense);
    expensesByCurrency.set(expense.currency, list);
  }

  const balancesByCurrency = [...expensesByCurrency.entries()].map(([currency, expenses]) => ({
    currency,
    balances: balancesFromExpenses(memberIds, expenses).map((item) => ({
      userId: item.userId,
      name: usersById.get(item.userId) ?? `User ${item.userId}`,
      net: item.net
    })),
    settlements: settlementsFromBalances(balancesFromExpenses(memberIds, expenses), usersById)
  }));

  return res.json({
    groupId: group.id,
    groupName: group.name,
    defaultCurrency: group.currency,
    balancesByCurrency
  });
});

// ── Direct (non-group) expenses ──────────────────────────────────────────────

const createDirectExpenseSchema = z.object({
  description: z.string().min(1),
  amount: z.number().positive(),
  paidById: z.number().int().positive(),
  currency: currencySchema.optional().default("USD"),
  type: z.enum(["expense", "refund"]).default("expense"),
  linkedExpenseId: z.number().int().positive().optional(),
  participantIds: z.array(z.number().int().positive()).min(2),
  payers: z.array(
    z.object({ userId: z.number().int().positive(), amount: z.number().positive() })
  ).optional(),
  splits: z.array(
    z.object({ userId: z.number().int().positive(), amount: z.number().nonnegative() })
  ).min(1)
});

app.post("/api/expenses", asyncRoute(async (req, res) => {
  const parsed = createDirectExpenseSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new ApiError(400, "INVALID_EXPENSE_PAYLOAD", "Expense payload is invalid", parsed.error.flatten());
  }

  ensureValidExpenseTotals(parsed.data.amount, parsed.data.splits, parsed.data.payers);
  ensureUsersAreAllowed(parsed.data.participantIds, parsed.data.paidById, parsed.data.splits, parsed.data.payers);
  await ensureUsersExist([
    ...parsed.data.participantIds,
    parsed.data.paidById,
    ...parsed.data.splits.map((split) => split.userId),
    ...(parsed.data.payers ?? []).map((payer) => payer.userId)
  ]);
  await ensureLinkedExpenseExists(parsed.data.linkedExpenseId, null);

  const expense = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const createdExpense = await tx.expense.create({
      data: {
        groupId: null,
        paidById: parsed.data.paidById,
        description: parsed.data.description,
        amount: parsed.data.amount,
        currency: parsed.data.currency,
        type: parsed.data.type,
        linkedExpenseId: parsed.data.linkedExpenseId ?? null,
        splits: { createMany: { data: parsed.data.splits } }
      }
    });

    if (parsed.data.payers && parsed.data.payers.length > 0) {
      await tx.expensePayer.createMany({
        data: parsed.data.payers.map((payer) => ({
          expenseId: createdExpense.id,
          userId: payer.userId,
          amount: payer.amount
        }))
      });
    }

    return tx.expense.findUniqueOrThrow({
      where: { id: createdExpense.id },
      include: {
        paidBy: { select: { id: true, name: true } },
        splits: { include: { user: { select: { id: true, name: true } } } },
        payers: { include: { user: { select: { id: true, name: true } } } }
      }
    });
  });

  return res.status(201).json(expense);
}));

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details ?? null
      }
    });
  }

  if (isPrismaKnownRequestError(err)) {
    const prismaErrorMap: Record<string, { status: number; code: string; message: string }> = {
      P2002: { status: 409, code: "CONFLICT", message: "A record with the same unique value already exists" },
      P2003: { status: 400, code: "INVALID_REFERENCE", message: "A related record was invalid or missing" },
      P2025: { status: 404, code: "RECORD_NOT_FOUND", message: "A required record was not found" }
    };
    const mappedError = prismaErrorMap[err.code] ?? {
      status: 400,
      code: "DATABASE_ERROR",
      message: "Database request failed"
    };

    return res.status(mappedError.status).json({
      error: {
        code: mappedError.code,
        message: mappedError.message,
        details: err.meta ?? null
      }
    });
  }

  console.error(err);
  return res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "Unexpected server error"
    }
  });
});

app.get("/api/expenses", async (req, res) => {
  // Optional: filter by participantId (userId must appear in splits)
  const participantId = req.query.participantId ? Number(req.query.participantId) : undefined;

  const expenses = await prisma.expense.findMany({
    where: {
      groupId: null,
      ...(participantId
        ? { splits: { some: { userId: participantId } } }
        : {})
    },
    include: {
      paidBy: { select: { id: true, name: true } },
      splits: { include: { user: { select: { id: true, name: true } } } },
      payers: { include: { user: { select: { id: true, name: true } } } }
    },
    orderBy: { createdAt: "desc" },
    take: 100
  });

  type DirectExpenseView = {
    id: number;
    description: string;
    amount: number;
    currency: string;
    type: string;
    linkedExpenseId: number | null;
    createdAt: Date;
    paidBy: { id: number; name: string };
    splits: Array<{ userId: number; amount: number; user: { id: number; name: string } }>;
    payers: Array<{ userId: number; amount: number; user: { id: number; name: string } }>;
  };

  return res.json(
    (expenses as DirectExpenseView[]).map((e) => ({
      id: e.id,
      description: e.description,
      amount: e.amount,
      currency: e.currency,
      type: e.type,
      linkedExpenseId: e.linkedExpenseId,
      createdAt: e.createdAt,
      paidBy: e.paidBy,
      splits: e.splits.map((s) => ({ userId: s.userId, name: s.user.name, amount: s.amount })),
      payers: e.payers.map((p) => ({ userId: p.userId, name: p.user.name, amount: p.amount }))
    }))
  );
});

app.get("/api/expenses/balances", async (req, res) => {
  // Requires participantIds query param (comma-separated)
  const raw = req.query.participantIds;
  if (!raw || typeof raw !== "string") {
    return res.status(400).json({ error: "participantIds query param required (comma-separated user ids)" });
  }
  const participantIds = raw.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (participantIds.length < 2) {
    return res.status(400).json({ error: "At least 2 participant ids required" });
  }

  const users = await prisma.user.findMany({
    where: { id: { in: participantIds } },
    select: { id: true, name: true }
  });
  const usersById = new Map<number, string>(users.map((u: { id: number; name: string }) => [u.id, u.name]));

  // Expenses where ALL of these participants appear (any split from any of them)
  const expenses = await prisma.expense.findMany({
    where: {
      groupId: null,
      splits: { some: { userId: { in: participantIds } } }
    },
    select: {
      amount: true,
      paidById: true,
      currency: true,
      type: true,
      splits: { select: { userId: true, amount: true } },
      payers: { select: { userId: true, amount: true } }
    }
  });

  const expensesByCurrency = new Map<string, typeof expenses>();
  for (const expense of expenses) {
    const list = expensesByCurrency.get(expense.currency) ?? [];
    list.push(expense);
    expensesByCurrency.set(expense.currency, list);
  }

  const balancesByCurrency = [...expensesByCurrency.entries()].map(([currency, currExpenses]) => ({
    currency,
    balances: balancesFromExpenses(participantIds, currExpenses).map((item) => ({
      userId: item.userId,
      name: usersById.get(item.userId) ?? `User ${item.userId}`,
      net: item.net
    })),
    settlements: settlementsFromBalances(balancesFromExpenses(participantIds, currExpenses), usersById)
  }));

  return res.json({ participantIds, balancesByCurrency });
});

app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});

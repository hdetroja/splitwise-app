import { useEffect, useMemo, useState } from "react";

type User = { id: number; name: string; email: string };
type Group = { id: number; name: string; currency: string; members: User[] };
type Balance = { userId: number; name: string; net: number };
type Settlement = {
  fromUserId: number;
  fromName: string;
  toUserId: number;
  toName: string;
  amount: number;
};
type BalanceByCurrency = { currency: string; balances: Balance[]; settlements: Settlement[] };
type GroupExpense = {
  id: number;
  description: string;
  amount: number;
  currency: string;
  type: string;
  linkedExpenseId: number | null;
  createdAt: string;
  paidBy: { id: number; name: string };
  splits: Array<{ userId: number; name: string; amount: number }>;
  payers: Array<{ userId: number; name: string; amount: number }>;
};
type BalancesResponse = {
  groupId: number;
  groupName: string;
  defaultCurrency: string;
  balancesByCurrency: BalanceByCurrency[];
};
type DirectBalancesResponse = {
  participantIds: number[];
  balancesByCurrency: BalanceByCurrency[];
};
type SplitMode = "equal" | "unequal" | "percentage" | "share" | "adjustment";
type PayerMode = "you" | "other";
type SplitPreview = {
  splits: Array<{ userId: number; amount: number }>;
  total: number;
  valid: boolean;
  message: string;
};

function formatMoney(value: number, currency: string) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency }).format(value);
}

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");

function resolveApiPath(path: string) {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  return `${API_BASE_URL}${path}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(resolveApiPath(path), {
    headers: { "Content-Type": "application/json" },
    ...init
  });

  if (!response.ok) {
    const rawBody = await response.text();
    let parsedBody: unknown = null;

    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = rawBody;
    }

    if (parsedBody && typeof parsedBody === "object" && "error" in parsedBody) {
      const errorValue = (parsedBody as { error: unknown }).error;
      if (typeof errorValue === "string") {
        throw new Error(errorValue);
      }
      if (errorValue && typeof errorValue === "object" && "message" in errorValue) {
        throw new Error(String((errorValue as { message: unknown }).message));
      }
    }

    if (typeof parsedBody === "string" && parsedBody.trim()) {
      throw new Error(parsedBody);
    }

    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json() as Promise<T>;
}

function round2(value: number) {
  return Number(value.toFixed(2));
}

function parseInputNumber(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function distributeRemainder(total: number, baseValues: number[]) {
  const rounded = baseValues.map((value) => round2(value));
  const sum = rounded.reduce((acc, value) => acc + value, 0);
  const delta = round2(total - sum);

  if (rounded.length) {
    rounded[rounded.length - 1] = round2(rounded[rounded.length - 1] + delta);
  }

  return rounded;
}

export default function App() {
  const [users, setUsers] = useState<User[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [currencies, setCurrencies] = useState<string[]>([]);
  const [defaultCurrency, setDefaultCurrency] = useState("USD");
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null);
  const [balancesByCurrency, setBalancesByCurrency] = useState<BalanceByCurrency[]>([]);
  const [recentExpenses, setRecentExpenses] = useState<GroupExpense[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");
  const [currentUserId, setCurrentUserId] = useState<number | null>(null);
  const [splitMode, setSplitMode] = useState<SplitMode>("equal");
  const [payerMode, setPayerMode] = useState<PayerMode>("you");
  const [splitInputs, setSplitInputs] = useState<Record<number, string>>({});
  const [refundForExpense, setRefundForExpense] = useState<GroupExpense | null>(null);
  const [expenseMode, setExpenseMode] = useState<"expense" | "refund">("expense");
  const [expenseScope, setExpenseScope] = useState<"group" | "direct">("group");
  const [multiPayerMode, setMultiPayerMode] = useState(false);
  const [multiPayerInputs, setMultiPayerInputs] = useState<Record<number, string>>({});

  // Direct (non-group) expenses
  const [directParticipantIds, setDirectParticipantIds] = useState<number[]>([]);
  const [directExpenseForm, setDirectExpenseForm] = useState({ description: "", amount: "", currency: "USD" });
  const [directSplitMode, setDirectSplitMode] = useState<SplitMode>("equal");
  const [directSplitInputs, setDirectSplitInputs] = useState<Record<number, string>>({});
  const [directMultiPayerInputs, setDirectMultiPayerInputs] = useState<Record<number, string>>({});
  const [directExpenses, setDirectExpenses] = useState<GroupExpense[]>([]);
  const [directBalances, setDirectBalances] = useState<BalanceByCurrency[]>([]);
  const [directExpenseMode, setDirectExpenseMode] = useState<"expense" | "refund">("expense");

  const [userForm, setUserForm] = useState({ name: "", email: "" });
  const [groupForm, setGroupForm] = useState({ name: "", memberIds: [] as number[], currency: "USD" });
  const [expenseForm, setExpenseForm] = useState({
    description: "",
    amount: "",
    paidById: 0,
    currency: "USD"
  });

  const selectedGroup = useMemo(
    () => groups.find((group) => group.id === selectedGroupId) ?? null,
    [groups, selectedGroupId]
  );
  const selectedGroupMembers = selectedGroup?.members ?? [];

  const paidById = useMemo(() => {
    if (multiPayerMode) {
      // When multi-payer mode, use the first payer with an amount as the primary paidBy (for DB FK)
      const firstPayer = selectedGroupMembers.find(
        (m) => parseInputNumber(multiPayerInputs[m.id] ?? "0") > 0
      );
      return firstPayer?.id ?? (currentUserId || 0);
    }
    if (payerMode === "you" && currentUserId) {
      return currentUserId;
    }
    return expenseForm.paidById || 0;
  }, [currentUserId, expenseForm.paidById, payerMode, multiPayerMode, multiPayerInputs, selectedGroupMembers]);

  const splitPreview = useMemo<SplitPreview>(() => {
    const total = Number(expenseForm.amount);
    const memberIds = selectedGroupMembers.map((member) => member.id);

    if (!selectedGroup || !memberIds.length) {
      return { splits: [], total: 0, valid: false, message: "Select a group first." };
    }

    if (!total || total <= 0) {
      return { splits: [], total: 0, valid: false, message: "Enter amount to preview split." };
    }

    try {
      const splits = computeSplits(total, splitMode, memberIds);
      const splitTotal = round2(splits.reduce((sum, item) => sum + item.amount, 0));
      return {
        splits,
        total: splitTotal,
        valid: Math.abs(splitTotal - total) <= 0.01,
        message: "Split preview is valid."
      };
    } catch (err) {
      return {
        splits: [],
        total: 0,
        valid: false,
        message: (err as Error).message
      };
    }
  }, [expenseForm.amount, selectedGroup, selectedGroupMembers, splitMode, splitInputs]);

  async function loadBase() {
    setLoading(true);
    setError("");
    try {
      const [nextUsers, nextGroups, nextCurrencies] = await Promise.all([
        api<User[]>("/api/users"),
        api<Group[]>("/api/groups"),
        api<string[]>("/api/currencies")
      ]);
      setUsers(nextUsers);
      setGroups(nextGroups);
      setCurrencies(nextCurrencies);
      if (!currentUserId && nextUsers.length) {
        setCurrentUserId(nextUsers[0].id);
      }
      if (nextGroups.length && !selectedGroupId) {
        setSelectedGroupId(nextGroups[0].id);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function loadBalances(groupId: number) {
    try {
      const data = await api<BalancesResponse>(`/api/groups/${groupId}/balances`);
      setBalancesByCurrency(data.balancesByCurrency);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function loadExpenses(groupId: number) {
    try {
      const data = await api<GroupExpense[]>(`/api/groups/${groupId}/expenses`);
      setRecentExpenses(data);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function resetSplitInputs(mode: SplitMode, memberIds: number[]) {
    if (!memberIds.length) {
      setSplitInputs({});
      return;
    }

    if (mode === "percentage") {
      const equalPercent = round2(100 / memberIds.length).toString();
      setSplitInputs(Object.fromEntries(memberIds.map((id) => [id, equalPercent])));
      return;
    }

    if (mode === "share") {
      setSplitInputs(Object.fromEntries(memberIds.map((id) => [id, "1"])));
      return;
    }

    if (mode === "adjustment") {
      setSplitInputs(Object.fromEntries(memberIds.map((id) => [id, "0"])));
      return;
    }

    setSplitInputs(Object.fromEntries(memberIds.map((id) => [id, ""])));
  }

  function computeSplits(total: number, mode: SplitMode, memberIds: number[], inputs?: Record<number, string>) {
    const resolvedInputs = inputs ?? splitInputs;
    if (!memberIds.length) {
      throw new Error("Select a group with members before adding an expense");
    }

    if (mode === "equal") {
      const equalAmount = total / memberIds.length;
      const amounts = distributeRemainder(total, memberIds.map(() => equalAmount));
      return memberIds.map((userId, index) => ({ userId, amount: amounts[index] }));
    }

    if (mode === "unequal") {
      const values = memberIds.map((id) => parseInputNumber(resolvedInputs[id] ?? "0"));
      const sum = round2(values.reduce((acc, value) => acc + value, 0));
      if (Math.abs(sum - total) > 0.01) {
        throw new Error("Unequal split amounts must add up to total");
      }
      return memberIds.map((userId, index) => ({ userId, amount: round2(values[index]) }));
    }

    if (mode === "percentage") {
      const values = memberIds.map((id) => parseInputNumber(resolvedInputs[id] ?? "0"));
      const percentSum = round2(values.reduce((acc, value) => acc + value, 0));
      if (Math.abs(percentSum - 100) > 0.01) {
        throw new Error("Percentages must add up to 100");
      }
      const amounts = distributeRemainder(
        total,
        values.map((percent) => (total * percent) / 100)
      );
      return memberIds.map((userId, index) => ({ userId, amount: amounts[index] }));
    }

    if (mode === "share") {
      const values = memberIds.map((id) => parseInputNumber(resolvedInputs[id] ?? "0"));
      const shareTotal = values.reduce((acc, value) => acc + value, 0);
      if (shareTotal <= 0) {
        throw new Error("Share split requires at least one positive share value");
      }
      const amounts = distributeRemainder(
        total,
        values.map((share) => (total * share) / shareTotal)
      );
      return memberIds.map((userId, index) => ({ userId, amount: amounts[index] }));
    }

    const equalBase = total / memberIds.length;
    const adjustments = memberIds.map((id) => parseInputNumber(resolvedInputs[id] ?? "0"));
    const adjustmentSum = round2(adjustments.reduce((acc, value) => acc + value, 0));
    if (Math.abs(adjustmentSum) > 0.01) {
      throw new Error("Adjustment values must add up to 0");
    }

    const raw = memberIds.map((_, index) => equalBase + adjustments[index]);
    if (raw.some((amount) => amount < -0.01)) {
      throw new Error("Adjusted split cannot create negative amounts");
    }
    const amounts = distributeRemainder(total, raw);
    return memberIds.map((userId, index) => ({ userId, amount: amounts[index] }));
  }

  useEffect(() => {
    void loadBase();
  }, []);

  useEffect(() => {
    if (selectedGroupId) {
      void loadBalances(selectedGroupId);
      void loadExpenses(selectedGroupId);
    } else {
      setBalancesByCurrency([]);
      setRecentExpenses([]);
    }
  }, [selectedGroupId]);

  useEffect(() => {
    if (selectedGroup?.currency) {
      setExpenseForm((prev) => ({ ...prev, currency: selectedGroup.currency }));
    }
  }, [selectedGroup?.currency]);

  useEffect(() => {
    if (!currencies.length) {
      return;
    }

    const effectiveDefaultCurrency = currencies.includes(defaultCurrency) ? defaultCurrency : currencies[0];
    if (effectiveDefaultCurrency !== defaultCurrency) {
      setDefaultCurrency(effectiveDefaultCurrency);
    }

    setGroupForm((prev) =>
      prev.currency === effectiveDefaultCurrency ? prev : { ...prev, currency: effectiveDefaultCurrency }
    );
    setDirectExpenseForm((prev) =>
      prev.currency === effectiveDefaultCurrency ? prev : { ...prev, currency: effectiveDefaultCurrency }
    );
    if (!selectedGroup) {
      setExpenseForm((prev) =>
        prev.currency === effectiveDefaultCurrency ? prev : { ...prev, currency: effectiveDefaultCurrency }
      );
    }
  }, [currencies, defaultCurrency, selectedGroup]);

  useEffect(() => {
    if (!directParticipantIds.length && users.length >= 2) {
      setDirectParticipantIds(users.slice(0, 2).map((user) => user.id));
    }
  }, [users, directParticipantIds.length]);

  useEffect(() => {
    const memberIds = selectedGroupMembers.map((member) => member.id);
    resetSplitInputs(splitMode, memberIds);
    resetMultiPayerInputs(memberIds);

    if (payerMode === "you" && currentUserId) {
      setExpenseForm((prev) => ({ ...prev, paidById: currentUserId }));
    } else if (memberIds.length) {
      setExpenseForm((prev) => ({ ...prev, paidById: prev.paidById || memberIds[0] }));
    }
  }, [splitMode, selectedGroupId, currentUserId, payerMode]);

  useEffect(() => {
    void loadDirectExpenses(directParticipantIds);
    void loadDirectBalances(directParticipantIds);
    setDirectSplitInputs(Object.fromEntries(directParticipantIds.map((id) => [id, ""])));
    setDirectMultiPayerInputs(Object.fromEntries(directParticipantIds.map((id) => [id, ""])));
  }, [directParticipantIds.join(",")]);

  const directSplitPreview = useMemo<SplitPreview>(() => {
    const total = Number(directExpenseForm.amount);
    if (directParticipantIds.length < 2) {
      return { splits: [], total: 0, valid: false, message: "Select at least 2 participants." };
    }
    if (!total || total <= 0) {
      return { splits: [], total: 0, valid: false, message: "Enter amount to preview split." };
    }
    try {
      const splits = computeSplits(total, directSplitMode, directParticipantIds, directSplitInputs);
      const splitTotal = round2(splits.reduce((sum, s) => sum + s.amount, 0));
      return { splits, total: splitTotal, valid: Math.abs(splitTotal - total) <= 0.01, message: "Split preview is valid." };
    } catch (err) {
      return { splits: [], total: 0, valid: false, message: (err as Error).message };
    }
  }, [directExpenseForm.amount, directParticipantIds, directSplitMode, directSplitInputs]);

  function openRefundForm(expense: GroupExpense) {
    setRefundForExpense(expense);
    setExpenseMode("refund");
    setExpenseForm((prev) => ({
      ...prev,
      description: `Refund: ${expense.description}`,
      amount: "",
      currency: expense.currency,
      paidById: expense.paidBy.id
    }));
    setPayerMode("other");
    setSplitMode("equal");
    const memberIds = selectedGroupMembers.map((m) => m.id);
    resetSplitInputs("equal", memberIds);
    // scroll expense card into view
    document.getElementById("expense-form-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function cancelRefund() {
    setRefundForExpense(null);
    setExpenseMode("expense");
    setExpenseForm((prev) => ({ ...prev, description: "", amount: "", paidById: 0 }));
  }

  function resetMultiPayerInputs(memberIds: number[]) {
    setMultiPayerInputs(Object.fromEntries(memberIds.map((id) => [id, ""])));
  }

  async function loadDirectExpenses(participantIds: number[]) {
    if (participantIds.length < 2) { setDirectExpenses([]); return; }
    const data = await api<GroupExpense[]>(`/api/expenses?participantId=${participantIds[0]}`);
    setDirectExpenses(data);
  }

  async function loadDirectBalances(participantIds: number[]) {
    if (participantIds.length < 2) { setDirectBalances([]); return; }
    const data = await api<DirectBalancesResponse>(`/api/expenses/balances?participantIds=${participantIds.join(",")}`);
    setDirectBalances(data.balancesByCurrency);
  }

  async function addDirectExpense(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (directParticipantIds.length < 2) { setError("Select at least 2 participants"); return; }
    const total = Number(directExpenseForm.amount);
    if (!total || total <= 0) { setError("Enter a valid amount"); return; }

    let splits: Array<{ userId: number; amount: number }>;
    try {
      splits = computeSplits(total, directSplitMode, directParticipantIds, directSplitInputs);
    } catch (err) {
      setError((err as Error).message);
      return;
    }

    const payers = directParticipantIds
      .map((id) => ({ userId: id, amount: parseInputNumber(directMultiPayerInputs[id] ?? "0") }))
      .filter((payer) => payer.amount > 0);

    if (!payers.length) {
      setError("Enter at least one payer amount");
      return;
    }

    const payerTotal = round2(payers.reduce((sum, payer) => sum + payer.amount, 0));
    if (Math.abs(payerTotal - total) > 0.01) {
      setError(`Payer amounts must add up to ${total}. Currently: ${payerTotal}`);
      return;
    }

    const paidByIdDirect = payers[0].userId;

    await api("/api/expenses", {
      method: "POST",
      body: JSON.stringify({
        description: directExpenseForm.description,
        amount: total,
        paidById: paidByIdDirect,
        currency: directExpenseForm.currency,
        type: directExpenseMode,
        participantIds: directParticipantIds,
        splits,
        payers
      })
    });

    setDirectExpenseForm((prev) => ({ ...prev, description: "", amount: "" }));
    setDirectExpenseMode("expense");
    setDirectMultiPayerInputs({});
    await loadDirectExpenses(directParticipantIds);
    await loadDirectBalances(directParticipantIds);
  }

  async function createUser(e: React.FormEvent) {
    e.preventDefault();
    await api<User>("/api/users", { method: "POST", body: JSON.stringify(userForm) });
    setUserForm({ name: "", email: "" });
    await loadBase();
  }

  async function createGroup(e: React.FormEvent) {
    e.preventDefault();
    const created = await api<Group>("/api/groups", {
      method: "POST",
      body: JSON.stringify(groupForm)
    });
    setGroupForm({ name: "", memberIds: [], currency: groupForm.currency });
    await loadBase();
    setSelectedGroupId(created.id);
  }

  async function addExpense(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedGroup) return;
    setError("");

    const total = Number(expenseForm.amount);
    if (!total || total <= 0) {
      setError("Enter a valid expense amount");
      return;
    }

    if (!paidById) {
      setError("Choose who paid for this expense");
      return;
    }

    let splits: Array<{ userId: number; amount: number }>;
    try {
      splits = computeSplits(
        total,
        splitMode,
        selectedGroup.members.map((member) => member.id)
      );
    } catch (err) {
      setError((err as Error).message);
      return;
    }

    let payers: Array<{ userId: number; amount: number }> | undefined;
    if (multiPayerMode) {
      payers = selectedGroup.members
        .map((m) => ({ userId: m.id, amount: parseInputNumber(multiPayerInputs[m.id] ?? "0") }))
        .filter((p) => p.amount > 0);
      const payerTotal = round2(payers.reduce((sum, p) => sum + p.amount, 0));
      if (Math.abs(payerTotal - total) > 0.01) {
        setError(`Payer amounts must add up to ${total}. Currently: ${payerTotal}`);
        return;
      }
    }

    await api(`/api/groups/${selectedGroup.id}/expenses`, {
      method: "POST",
      body: JSON.stringify({
        description: expenseForm.description,
        amount: total,
        paidById,
        currency: expenseForm.currency,
        type: expenseMode,
        linkedExpenseId: refundForExpense?.id ?? undefined,
        splits,
        payers
      })
    });

    setExpenseForm((prev) => ({ ...prev, description: "", amount: "", paidById: 0 }));
    setRefundForExpense(null);
    setExpenseMode("expense");
    setMultiPayerMode(false);
    setMultiPayerInputs({});
    await loadBalances(selectedGroup.id);
    await loadExpenses(selectedGroup.id);
  }

  function updateSplitValue(userId: number, value: string) {
    setSplitInputs((prev) => ({ ...prev, [userId]: value }));
  }

  const splitLabelByMode: Record<SplitMode, string> = {
    equal: "Splits equally among all members.",
    unequal: "Enter exact amount each member owes.",
    percentage: "Enter percentages that total 100.",
    share: "Enter shares (weights) for each member.",
    adjustment: "Adjust equal split values; adjustments must total 0."
  };

  return (
    <main className="page">
      <section className="hero">
        <p className="eyebrow">Splitwise Clone</p>
        <h1>Neon split engine for squads, trips, and shared chaos.</h1>
        <p className="subtitle">Track who paid, how it splits, and settle faster across currencies.</p>
      </section>

      {error ? <p className="error">{error}</p> : null}
      {loading ? <p>Loading data...</p> : null}

      <section className="card whoami">
        <h2>Profile</h2>
        <label className="label">You are</label>
        <select
          value={currentUserId ?? ""}
          onChange={(e) => setCurrentUserId(Number(e.target.value))}
        >
          <option value="">Select your user</option>
          {users.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name} ({user.email})
            </option>
          ))}
        </select>
        <label className="label">Default Currency</label>
        <select
          value={defaultCurrency}
          onChange={(e) => setDefaultCurrency(e.target.value)}
        >
          {currencies.map((currency) => (
            <option key={currency} value={currency}>
              {currency}
            </option>
          ))}
        </select>
      </section>

      <div className="grid">
        <article className="card">
          <h2>Create User</h2>
          <form onSubmit={createUser}>
            <input
              placeholder="Name"
              value={userForm.name}
              onChange={(e) => setUserForm((prev) => ({ ...prev, name: e.target.value }))}
              required
            />
            <input
              placeholder="Email"
              type="email"
              value={userForm.email}
              onChange={(e) => setUserForm((prev) => ({ ...prev, email: e.target.value }))}
              required
            />
            <button type="submit">Add User</button>
          </form>
        </article>

        <article className="card">
          <h2>Create Group</h2>
          <form onSubmit={createGroup}>
            <input
              placeholder="Group name"
              value={groupForm.name}
              onChange={(e) => setGroupForm((prev) => ({ ...prev, name: e.target.value }))}
              required
            />
            <label className="label">Members</label>
            <div className="chips">
              {users.map((user) => {
                const active = groupForm.memberIds.includes(user.id);
                return (
                  <button
                    type="button"
                    key={user.id}
                    className={active ? "chip active" : "chip"}
                    onClick={() =>
                      setGroupForm((prev) => ({
                        ...prev,
                        memberIds: active
                          ? prev.memberIds.filter((id) => id !== user.id)
                          : [...prev.memberIds, user.id]
                      }))
                    }
                  >
                    {user.name}
                  </button>
                );
              })}
            </div>
            <label className="label">Default Currency</label>
            <select
              value={groupForm.currency}
              onChange={(e) => setGroupForm((prev) => ({ ...prev, currency: e.target.value }))}
            >
              {currencies.map((currency) => (
                <option key={currency} value={currency}>
                  {currency}
                </option>
              ))}
            </select>
            <button type="submit" disabled={!groupForm.memberIds.length}>
              Create Group
            </button>
          </form>
        </article>

        <article className="card" id="expense-form-card">
          <div className="toggle-row" style={{ marginBottom: "0.5rem" }}>
            <h2 style={{ margin: 0 }}>
              {expenseScope === "group"
                ? expenseMode === "refund"
                  ? "Add Refund"
                  : "Add Expense"
                : directExpenseMode === "refund"
                  ? "Add Refund"
                  : "Add Direct Expense"}
            </h2>
            <div style={{ display: "flex", gap: "0.5rem", marginLeft: "auto" }}>
              <button
                type="button"
                className={(expenseScope === "group" ? expenseMode : directExpenseMode) === "expense" ? "chip active" : "chip"}
                onClick={() => {
                  if (expenseScope === "group") {
                    setExpenseMode("expense");
                    cancelRefund();
                  } else {
                    setDirectExpenseMode("expense");
                  }
                }}
              >Expense</button>
              <button
                type="button"
                className={(expenseScope === "group" ? expenseMode : directExpenseMode) === "refund" ? "chip active" : "chip"}
                onClick={() => {
                  if (expenseScope === "group") {
                    setExpenseMode("refund");
                    setRefundForExpense(null);
                  } else {
                    setDirectExpenseMode("refund");
                  }
                }}
              >Refund</button>
            </div>
          </div>

          {expenseScope === "group" && refundForExpense ? (
            <div className="refund-banner">
              <div>
                <strong>Refund linked to:</strong> {refundForExpense.description}
                <br />
                <span className="hint">Original: {formatMoney(refundForExpense.amount, refundForExpense.currency)} paid by {refundForExpense.paidBy.name}</span>
              </div>
              <button type="button" className="chip" onClick={cancelRefund}>✕ Cancel</button>
            </div>
          ) : null}
          <label className="label">Split with</label>
          <div className="toggle-row" style={{ marginBottom: "0.75rem" }}>
            <button
              type="button"
              className={expenseScope === "group" ? "chip active" : "chip"}
              onClick={() => setExpenseScope("group")}
            >
              Group
            </button>
            <button
              type="button"
              className={expenseScope === "direct" ? "chip active" : "chip"}
              onClick={() => {
                setExpenseScope("direct");
                cancelRefund();
              }}
            >
              Users only
            </button>
          </div>

          {expenseScope === "group" ? (
            <>
              <label className="label">Group</label>
              <select
                value={selectedGroupId ?? ""}
                onChange={(e) => setSelectedGroupId(Number(e.target.value))}
              >
                <option value="">Choose a group</option>
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
              </select>

              <form onSubmit={addExpense}>
            <input
              placeholder="Expense title"
              value={expenseForm.description}
              onChange={(e) => setExpenseForm((prev) => ({ ...prev, description: e.target.value }))}
              required
            />
            <input
              placeholder="Amount"
              type="number"
              min={0}
              step="0.01"
              value={expenseForm.amount}
              onChange={(e) => setExpenseForm((prev) => ({ ...prev, amount: e.target.value }))}
              required
            />
            <select
              value={expenseForm.currency}
              onChange={(e) => setExpenseForm((prev) => ({ ...prev, currency: e.target.value }))}
              required
            >
              {currencies.map((currency) => (
                <option key={currency} value={currency}>
                  {currency}
                </option>
              ))}
            </select>

            <label className="label">Paid by</label>
            <div className="toggle-row">
              <button
                type="button"
                className={!multiPayerMode && payerMode === "you" ? "chip active" : "chip"}
                onClick={() => { setPayerMode("you"); setMultiPayerMode(false); }}
              >
                You
              </button>
              <button
                type="button"
                className={!multiPayerMode && payerMode === "other" ? "chip active" : "chip"}
                onClick={() => { setPayerMode("other"); setMultiPayerMode(false); }}
              >
                Other member
              </button>
              <button
                type="button"
                className={multiPayerMode ? "chip active" : "chip"}
                onClick={() => {
                  setMultiPayerMode(true);
                  resetMultiPayerInputs(selectedGroupMembers.map((m) => m.id));
                }}
              >
                Multiple payers
              </button>
            </div>

            {!multiPayerMode && payerMode === "other" ? (
              <select
                value={expenseForm.paidById || ""}
                onChange={(e) => setExpenseForm((prev) => ({ ...prev, paidById: Number(e.target.value) }))}
                required
              >
                <option value="">Select payer</option>
                {selectedGroupMembers.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            ) : null}

            {multiPayerMode ? (
              <div className="split-grid">
                <p className="hint">Enter each payer's contribution (must total the expense amount).</p>
                {selectedGroupMembers.map((member) => (
                  <label key={member.id} className="split-input-row">
                    <span>{member.name}</span>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      value={multiPayerInputs[member.id] ?? ""}
                      onChange={(e) =>
                        setMultiPayerInputs((prev) => ({ ...prev, [member.id]: e.target.value }))
                      }
                      placeholder="0"
                    />
                  </label>
                ))}
                {(() => {
                  const total = Number(expenseForm.amount) || 0;
                  const payerTotal = round2(
                    selectedGroupMembers.reduce(
                      (sum, m) => sum + parseInputNumber(multiPayerInputs[m.id] ?? "0"),
                      0
                    )
                  );
                  const diff = round2(Math.abs(payerTotal - total));
                  return total > 0 ? (
                    <p className={diff <= 0.01 ? "hint plus" : "hint minus"}>
                      {diff <= 0.01 ? "✓ Payer total matches" : `${payerTotal} of ${total} entered (${diff > 0 ? "+" : ""}${round2(payerTotal - total)} remaining)`}
                    </p>
                  ) : null;
                })()}
              </div>
            ) : null}

            <label className="label">Split mode</label>
            <div className="split-modes">
              {(["equal", "unequal", "percentage", "share", "adjustment"] as SplitMode[]).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  className={splitMode === mode ? "chip active" : "chip"}
                  onClick={() => setSplitMode(mode)}
                >
                  {mode}
                </button>
              ))}
            </div>
            <p className="hint">{splitLabelByMode[splitMode]}</p>

            {splitMode !== "equal" ? (
              <div className="split-grid">
                {selectedGroupMembers.map((member) => (
                  <label key={member.id} className="split-input-row">
                    <span>{member.name}</span>
                    <input
                      type="number"
                      step="0.01"
                      value={splitInputs[member.id] ?? ""}
                      onChange={(e) => updateSplitValue(member.id, e.target.value)}
                      placeholder={splitMode === "share" ? "1" : "0"}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            <div className="preview-panel">
              <div className="preview-head">
                <span>Live split preview</span>
                <strong className={splitPreview.valid ? "plus" : "minus"}>{splitPreview.message}</strong>
              </div>

              {splitPreview.splits.length ? (
                <ul className="preview-list">
                  {splitPreview.splits.map((split) => {
                    const memberName =
                      selectedGroupMembers.find((member) => member.id === split.userId)?.name ?? `User ${split.userId}`;
                    return (
                      <li key={split.userId}>
                        <span>{memberName}</span>
                        <strong>{formatMoney(split.amount, expenseForm.currency)}</strong>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {splitPreview.splits.length ? (
                <p className="preview-total">Total: {formatMoney(splitPreview.total, expenseForm.currency)}</p>
              ) : null}
            </div>

            <button type="submit" disabled={!selectedGroup || !splitPreview.valid || (multiPayerMode && (() => {
              const total = Number(expenseForm.amount) || 0;
              const payerTotal = round2(selectedGroupMembers.reduce((sum, m) => sum + parseInputNumber(multiPayerInputs[m.id] ?? "0"), 0));
              return Math.abs(payerTotal - total) > 0.01;
            })())}>
              {expenseMode === "refund" ? "Submit Refund" : "Add Expense"}
            </button>
              </form>
            </>
          ) : (
            <>
              <label className="label">Participants</label>
              <div className="chips">
                {users.map((user) => {
                  const active = directParticipantIds.includes(user.id);
                  return (
                    <button
                      type="button"
                      key={user.id}
                      className={active ? "chip active" : "chip"}
                      onClick={() =>
                        setDirectParticipantIds((prev) =>
                          active ? prev.filter((id) => id !== user.id) : [...prev, user.id]
                        )
                      }
                    >
                      {user.name}
                    </button>
                  );
                })}
              </div>

              <form onSubmit={addDirectExpense} style={{ marginTop: "1rem" }}>
                <input
                  placeholder="Expense title"
                  value={directExpenseForm.description}
                  onChange={(e) => setDirectExpenseForm((prev) => ({ ...prev, description: e.target.value }))}
                  required
                />
                <input
                  placeholder="Amount"
                  type="number"
                  min={0}
                  step="0.01"
                  value={directExpenseForm.amount}
                  onChange={(e) => setDirectExpenseForm((prev) => ({ ...prev, amount: e.target.value }))}
                  required
                />
                <select
                  value={directExpenseForm.currency}
                  onChange={(e) => setDirectExpenseForm((prev) => ({ ...prev, currency: e.target.value }))}
                >
                  {currencies.map((currency) => (
                    <option key={currency} value={currency}>
                      {currency}
                    </option>
                  ))}
                </select>

                <label className="label">Paid by</label>
                <div className="split-grid">
                  {directParticipantIds.map((id) => {
                    const user = users.find((candidate) => candidate.id === id);
                    return user ? (
                      <label key={id} className="split-input-row">
                        <span>{user.name}</span>
                        <input
                          type="number"
                          step="0.01"
                          min={0}
                          value={directMultiPayerInputs[id] ?? ""}
                          onChange={(e) =>
                            setDirectMultiPayerInputs((prev) => ({ ...prev, [id]: e.target.value }))
                          }
                          placeholder="0"
                        />
                      </label>
                    ) : null;
                  })}
                </div>

                <label className="label">Split mode</label>
                <div className="split-modes">
                  {(["equal", "unequal", "percentage", "share", "adjustment"] as SplitMode[]).map((mode) => (
                    <button
                      type="button"
                      key={mode}
                      className={directSplitMode === mode ? "chip active" : "chip"}
                      onClick={() => {
                        setDirectSplitMode(mode);
                        setDirectSplitInputs(Object.fromEntries(directParticipantIds.map((id) => [id, ""])));
                      }}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
                <p className="hint">{splitLabelByMode[directSplitMode]}</p>

                {directSplitMode !== "equal" ? (
                  <div className="split-grid">
                    {directParticipantIds.map((id) => {
                      const user = users.find((candidate) => candidate.id === id);
                      return user ? (
                        <label key={id} className="split-input-row">
                          <span>{user.name}</span>
                          <input
                            type="number"
                            step="0.01"
                            value={directSplitInputs[id] ?? ""}
                            onChange={(e) =>
                              setDirectSplitInputs((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                            placeholder={directSplitMode === "share" ? "1" : "0"}
                          />
                        </label>
                      ) : null;
                    })}
                  </div>
                ) : null}

                <div className="preview-panel">
                  <div className="preview-head">
                    <span>Live split preview</span>
                    <strong className={directSplitPreview.valid ? "plus" : "minus"}>
                      {directSplitPreview.message}
                    </strong>
                  </div>

                  {directSplitPreview.splits.length ? (
                    <ul className="preview-list">
                      {directSplitPreview.splits.map((split) => {
                        const user = users.find((candidate) => candidate.id === split.userId);
                        return (
                          <li key={split.userId}>
                            <span>{user?.name ?? `User ${split.userId}`}</span>
                            <strong>{formatMoney(split.amount, directExpenseForm.currency)}</strong>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}

                  {directSplitPreview.splits.length ? (
                    <p className="preview-total">
                      Total: {formatMoney(directSplitPreview.total, directExpenseForm.currency)}
                    </p>
                  ) : null}
                </div>

                <button
                  type="submit"
                  disabled={
                    directParticipantIds.length < 2 ||
                    !directSplitPreview.valid ||
                    (() => {
                      const total = Number(directExpenseForm.amount) || 0;
                      const payerTotal = round2(
                        directParticipantIds.reduce(
                          (sum, id) => sum + parseInputNumber(directMultiPayerInputs[id] ?? "0"),
                          0
                        )
                      );
                      return Math.abs(payerTotal - total) > 0.01;
                    })()
                  }
                >
                  {directExpenseMode === "refund" ? "Submit Refund" : "Add Direct Expense"}
                </button>
              </form>
            </>
          )}
        </article>

        <article className="card balances">
          <h2>Balances</h2>
          {!selectedGroup ? <p>Select a group to view balances.</p> : null}
          {balancesByCurrency.map((bucket) => (
            <div key={bucket.currency} className="currency-bucket">
              <h3>{bucket.currency}</h3>
              <ul>
                {bucket.balances.map((item) => (
                  <li key={`${bucket.currency}-${item.userId}`}>
                    <span>{item.name}</span>
                    <strong className={item.net >= 0 ? "plus" : "minus"}>
                      {formatMoney(item.net, bucket.currency)}
                    </strong>
                  </li>
                ))}
              </ul>
              <p className="label settlement-title">Suggested settlements</p>
              {bucket.settlements.length ? (
                <ul className="settlement-list">
                  {bucket.settlements.map((settlement, index) => (
                    <li key={`${bucket.currency}-${settlement.fromUserId}-${settlement.toUserId}-${index}`}>
                      <span>
                        {settlement.fromName} pays {settlement.toName}
                      </span>
                      <strong>{formatMoney(settlement.amount, bucket.currency)}</strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">No settlement needed for this currency.</p>
              )}
            </div>
          ))}
        </article>

        <article className="card">
          <h2>Recent Expenses</h2>
          {!selectedGroup ? <p>Select a group to view expenses.</p> : null}
          {selectedGroup && !recentExpenses.length ? <p className="hint">No expenses yet.</p> : null}
          <ul className="expense-list">
            {recentExpenses.map((expense) => (
              <li key={expense.id} className="expense-item">
                <div className="expense-row">
                  <span className="expense-title">
                    {expense.type === "refund" ? <span className="badge refund-badge">REFUND</span> : null}
                    {expense.linkedExpenseId ? <span className="badge linked-badge">LINKED</span> : null}
                    <strong>{expense.description}</strong>
                  </span>
                  <strong className={expense.type === "refund" ? "minus" : ""}>
                    {expense.type === "refund" ? "-" : ""}{formatMoney(expense.amount, expense.currency)}
                  </strong>
                </div>
                <p className="hint">Paid by {expense.paidBy.name}</p>
                <p className="hint small">
                  {expense.splits.map((split) => `${split.name}: ${formatMoney(split.amount, expense.currency)}`).join(" | ")}
                </p>
                <button
                  type="button"
                  className="chip refund-btn"
                  onClick={() => openRefundForm(expense)}
                >
                  + Add Refund
                </button>
              </li>
            ))}
          </ul>
        </article>
      </div>

      {/* ── Direct (non-group) Expenses ─────────────────────────────────── */}
      <section className="card" style={{ marginTop: "2rem" }}>
        <h2>Direct Activity <span className="hint" style={{ fontSize: "0.85em", fontWeight: "normal" }}>(balances and history for users-only expenses)</span></h2>

        <label className="label">Participants</label>
        <div className="chips">
          {users.map((user) => {
            const active = directParticipantIds.includes(user.id);
            return (
              <button
                type="button"
                key={user.id}
                className={active ? "chip active" : "chip"}
                onClick={() =>
                  setDirectParticipantIds((prev) =>
                    active ? prev.filter((id) => id !== user.id) : [...prev, user.id]
                  )
                }
              >
                {user.name}
              </button>
            );
          })}
        </div>

        <div className="grid" style={{ marginTop: "1rem" }}>
          <article className="card balances">
            <h3>Balances</h3>
            {directParticipantIds.length < 2 ? <p className="hint">Select participants to see balances.</p> : null}
            {directBalances.map((bucket) => (
              <div key={bucket.currency} className="currency-bucket">
                <h4>{bucket.currency}</h4>
                <ul>
                  {bucket.balances.map((item) => (
                    <li key={`d-${bucket.currency}-${item.userId}`}>
                      <span>{item.name}</span>
                      <strong className={item.net >= 0 ? "plus" : "minus"}>{formatMoney(item.net, bucket.currency)}</strong>
                    </li>
                  ))}
                </ul>
                <p className="label settlement-title">Suggested settlements</p>
                {bucket.settlements.length ? (
                  <ul className="settlement-list">
                    {bucket.settlements.map((s, i) => (
                      <li key={`d-${bucket.currency}-${s.fromUserId}-${s.toUserId}-${i}`}>
                        <span>{s.fromName} pays {s.toName}</span>
                        <strong>{formatMoney(s.amount, bucket.currency)}</strong>
                      </li>
                    ))}
                  </ul>
                ) : (directParticipantIds.length >= 2 ? <p className="hint">All settled up.</p> : null)}
              </div>
            ))}
          </article>

          <article className="card">
            <h3>Direct Expense History</h3>
            {directParticipantIds.length < 2 ? <p className="hint">Select participants to view history.</p> : null}
            {directParticipantIds.length >= 2 && !directExpenses.length ? <p className="hint">No direct expenses yet.</p> : null}
            <ul className="expense-list">
              {directExpenses.map((expense) => (
                <li key={expense.id} className="expense-item">
                  <div className="expense-row">
                    <span className="expense-title">
                      {expense.type === "refund" ? <span className="badge refund-badge">REFUND</span> : null}
                      <strong>{expense.description}</strong>
                    </span>
                    <strong className={expense.type === "refund" ? "minus" : ""}>
                      {expense.type === "refund" ? "-" : ""}{formatMoney(expense.amount, expense.currency)}
                    </strong>
                  </div>
                  <p className="hint">Paid by {expense.paidBy.name}</p>
                  <p className="hint small">
                    {expense.splits.map((s) => `${s.name}: ${formatMoney(s.amount, expense.currency)}`).join(" | ")}
                  </p>
                </li>
              ))}
            </ul>
          </article>
        </div>
      </section>
    </main>
  );
}

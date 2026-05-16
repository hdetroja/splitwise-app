import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  await prisma.expenseSplit.deleteMany();
  await prisma.expense.deleteMany();
  await prisma.groupMember.deleteMany();
  await prisma.group.deleteMany();
  await prisma.user.deleteMany();

  const passwordHash = "demo123";

  const [alice, bob, carol] = await Promise.all([
    prisma.user.create({ data: { name: "Alice", email: "alice@example.com", passwordHash } }),
    prisma.user.create({ data: { name: "Bob", email: "bob@example.com", passwordHash } }),
    prisma.user.create({ data: { name: "Carol", email: "carol@example.com", passwordHash } })
  ]);

  const trip = await prisma.group.create({ data: { name: "Goa Trip", currency: "USD" } });

  await prisma.groupMember.createMany({
    data: [
      { groupId: trip.id, userId: alice.id },
      { groupId: trip.id, userId: bob.id },
      { groupId: trip.id, userId: carol.id }
    ]
  });

  const expense = await prisma.expense.create({
    data: {
      groupId: trip.id,
      paidById: alice.id,
      description: "Dinner",
      amount: 90,
      currency: "USD"
    }
  });

  await prisma.expenseSplit.createMany({
    data: [
      { expenseId: expense.id, userId: alice.id, amount: 30 },
      { expenseId: expense.id, userId: bob.id, amount: 30 },
      { expenseId: expense.id, userId: carol.id, amount: 30 }
    ]
  });
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });

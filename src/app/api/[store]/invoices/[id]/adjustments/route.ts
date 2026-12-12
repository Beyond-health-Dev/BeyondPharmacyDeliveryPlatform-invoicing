import { resolveStore } from "@/lib/store";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { prisma } from "@/lib/db";
import { validMoney, cents } from "@/lib/billing";
import { z } from "zod";
export async function POST(req: Request, { params }: { params: Promise<{ store: string; id: string }> }) {
  const { store, id } = await params;
  const access = await requireStoreAdmin(await resolveStore(store));
  if (access.error) return access.error;
  const data = z
    .object({
      requestKey: z.string().uuid(),
      amount: z.number().refine((n) => validMoney(n) && n !== 0),
      reason: z.string().trim().min(1).max(300),
    })
    .safeParse(await req.json().catch(() => null));
  if (!data.success)
    return Response.json({ error: "Provide a signed amount in dollars and a reason." }, { status: 400 });
  const invoice = await prisma.invoice.findFirst({
    where: { id, storeId: access.store.id, status: "FINALIZED" },
  });
  if (!invoice) return Response.json({ error: "Finalized invoice not found" }, { status: 404 });
  const { requestKey, reason, amount } = data.data;
  const result = await prisma.invoiceAdjustment.upsert({
    where: { requestKey },
    create: {
      invoiceId: id,
      actorId: access.session.user.id,
      reason,
      amountCents: cents(amount),
      requestKey,
    },
    update: {},
  });
  if (
    result.invoiceId !== id ||
    result.amountCents !== cents(amount) ||
    result.reason !== reason ||
    result.actorId !== access.session.user.id
  )
    return Response.json({ error: "Correction changed" }, { status: 409 });
  return Response.json(result);
}

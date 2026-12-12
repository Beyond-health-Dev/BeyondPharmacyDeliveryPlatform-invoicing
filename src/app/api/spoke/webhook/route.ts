import {createHash} from "node:crypto";
import {NextRequest,NextResponse} from "next/server";
import {prisma} from "@/lib/db";
import {verifySpokeSignature} from "@/lib/spoke";
import {processInbox} from "@/lib/spokeInbox";
export async function POST(req: NextRequest) {
  const webhookSecret = process.env.SPOKE_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    return NextResponse.json(
      { error: "Spoke webhook secret is not configured" },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const isValid = verifySpokeSignature({
    rawBody,
    signature: req.headers.get("spoke-signature"),
    secret: webhookSecret,
  });

  if (!isValid) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if(!event||typeof event!=="object")return NextResponse.json({error:"Invalid envelope"},{status:400});
  const fingerprint=createHash("sha256").update(rawBody).digest("hex");
  let saved;
  try{
    saved=await prisma.spokeInbox.upsert({where:{fingerprint},create:{fingerprint,payload:JSON.parse(rawBody)},update:{}});
  }catch{return NextResponse.json({error:"Unable to receive event"},{status:503})}
  if(saved.state==="DONE")return NextResponse.json({ok:true,replayed:true});
  try{return await processInbox(fingerprint,saved.payload)}
  catch{return NextResponse.json({ok:true,queued:true})}
}

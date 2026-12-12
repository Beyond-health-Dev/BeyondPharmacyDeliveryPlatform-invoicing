import type {Prisma} from "@prisma/client";
import {prisma} from "./db";
import {requireStoreAdmin} from "./storeAccess";
import {resolveStore} from "./store";
import {validDay,vancouverTodayKey,vancouverWeekRange} from "./vancouverDate";
import {hasRecurringSkipForDate,isVacationHoldActive} from "./recurringHolds";
import {NextRequest,NextResponse} from "next/server";
import {isSelectedSpokeProvider} from "./spokeDispatch";

type Tx=Prisma.TransactionClient;
export async function lockProfile(tx:Tx,id:string,storeId:string){
 await tx.$queryRawUnsafe('SELECT id FROM "RecurringOrder" WHERE id=$1 AND "storeId"=$2 FOR UPDATE',id,storeId);
 return tx.recurringOrder.findUnique({where:{id,storeId},include:{skips:true,assignedDriver:true,deliveryZone:{include:{defaultDriver:true}}}});
}
export async function pauseWork(tx:Tx,id:string,storeId:string,from:Date,until?:Date){
 const scheduledDate={gte:from,lt:until};
 const scoped={recurringOrderId:id,storeId,scheduledDate,isInvoiced:false};
 await tx.order.updateMany({where:{...scoped,status:{in:["PENDING","ASSIGNED"]}},data:{status:"CANCELLED",held:true,cancelledAt:new Date()}});
 const collected=await tx.order.updateManyAndReturn({where:{...scoped,status:{in:["PICKED_UP","IN_TRANSIT","FAILED"]}},data:{held:true},select:{id:true}});
 const external=await tx.externalDispatch.updateManyAndReturn({where:{profileId:id,storeId,scheduledDate,status:{notIn:["DELIVERED","CANCELLED"]}},data:{holdState:"WITHDRAWAL_REQUESTED"},select:{id:true}});
 for(const stop of [...collected,...external]){
  const incidentKey="hold:"+storeId+":"+stop.id;
  await tx.notification.upsert({where:{incidentKey},create:{storeId,incidentKey,type:"SPOKE_CANCEL_INCOMPLETE",message:(collected.includes(stop)?"Contact the driver to confirm return":"Anchor withdrawal pending. Confirm removal")+" · "+stop.id},update:{resolvedAt:null,isRead:false}});
 }
 return collected.length+external.length;
}
export class Confirmation extends Error {}
export async function restoreToday(tx:Tx,id:string,storeId:string,confirmed?:string){
 const r=await lockProfile(tx,id,storeId);
 if(!r?.isActive)return;
 const dayStart=new Date(vancouverTodayKey());
 const weekStart=vancouverWeekRange().weekStart;
 if(!JSON.parse(r.activeDays).includes(dayStart.getUTCDay()) || isVacationHoldActive(r,dayStart)||hasRecurringSkipForDate(r.skips,{dayStart,weekStart}))return;
 const weeks=Math.round((+weekStart-(+r.recurrenceAnchorDate-r.recurrenceAnchorDate.getUTCDay()*86400000))/604800000);
 if(r.recurrenceIntervalWeeks>1&&(weeks<0||weeks%r.recurrenceIntervalWeeks))return;
 const work=await tx.order.findFirst({where:{recurringOrderId:id,storeId,scheduledDate:dayStart}});
 const sent=await tx.externalDispatch.findFirst({where:{profileId:id,storeId,scheduledDate:dayStart}});
 if(sent || work && (!work.held ||work.status!=="CANCELLED"))return sent?.holdState||work?.held?"Confirm custody in Activity before restoring this delivery.":undefined;
 const driver=r.assignedDriver??r.deliveryZone.defaultDriver;
 if(!driver?.isActive||driver.storeId!==storeId||!r.deliveryZone.isActive)return "Select an active driver and zone, then generate today's delivery.";
 const external=isSelectedSpokeProvider(driver.id);
 const target=(external?"Anchor":driver.name)+" · "+r.deliveryAddress+" · "+r.deliveryCity;
 if(confirmed!==target)throw new Confirmation(target);
 if(external){
   if(work)return "The routing changed. Reconcile the cancelled internal order before sending to Anchor.";
   return "GENERATE";
 }
 if(work)await tx.order.update({where:{id:work.id,held:true,status:"CANCELLED"},data:{status:"ASSIGNED",held:false,cancelledAt:null,assignedDriverId:driver.id}});
 else return "GENERATE";
}
export async function finishRestore(outcome:string|undefined,id:string,storeId:string){
 if(outcome!=="GENERATE")return outcome;
 const {generateRecurringOrders}=await import("./cron");
 const result=await generateRecurringOrders(new Date(),{storeId,profileId:id,runStallWatchdog:false});
 return result.created?undefined:"Hold removed. Check Orders and Activity for today’s dispatch before retrying.";
}
export function holdAction(remove:boolean){
 return async (req:NextRequest,{params}:{params:Promise<{store:string;id:string}>})=>{
 const {store:slug,id}=await params;
 const access=await requireStoreAdmin(await resolveStore(slug));
 if(access.error)return access.error;
 const storeId=access.store.id;
 const raw=await req.text();
 const body=raw?await Promise.resolve().then(()=>JSON.parse(raw)).catch(()=>null):{};
 if(!body||typeof body!=="object"||Array.isArray(body)||("skipDate" in body&&!validDay(body.skipDate))||("scope" in body&&!["DAY","WEEK"].includes(body.scope))||(body.scope==="DAY"&&!body.skipDate))return NextResponse.json({error:"Invalid hold date or scope"},{status:400});
 const scope=body.scope??(body.skipDate?"DAY":"WEEK");
 const skipDate=body.skipDate?new Date(body.skipDate):vancouverWeekRange().weekStart;
 if(scope==="WEEK"&&skipDate.getUTCDay()!==0)return NextResponse.json({error:"Week must begin Sunday"},{status:400});
 const reason=typeof body.reason==="string"&&body.reason.trim()?body.reason.trim().slice(0,300):"Reason not recorded";
 const key={recurringOrderId:id,scope,skipDate};
 try{
 const result=await prisma.$transaction(async tx=>{
  const profile=await lockProfile(tx,id,storeId);
  if(!profile)return null;
  if(remove){
   const removed=await tx.recurringOrderSkip.deleteMany({where:key});
   const today=new Date(vancouverTodayKey());
   if(removed.count && today>=skipDate && +today<+skipDate+86400000*(scope==="DAY"?1:7))return {outcome:await restoreToday(tx,id,storeId,body.confirmTarget)};
   return {};
  }
  const author={reason,createdById:access.session.user.id};
  const saved=await tx.recurringOrderSkip.upsert({where:{recurringOrderId_skipDate_scope:key},create:{...key,...author},update:author});
  const pending=await pauseWork(tx,id,storeId,skipDate,new Date(+skipDate+86400000*(scope==="DAY"?1:7)));
  return {...saved,pending};
 });
 if(!result)return NextResponse.json({error:"Profile unavailable"},{status:404});
 const warning=await finishRestore("outcome" in result?result.outcome:undefined,id,storeId);
 return NextResponse.json({...result,warning},{status:remove?200:201});
 }catch(e){if(e instanceof Confirmation)return NextResponse.json({confirmTarget:e.message},{status:409});throw e}
 };
}

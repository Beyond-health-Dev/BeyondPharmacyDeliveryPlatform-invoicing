import type {ExternalDispatch} from "@prisma/client";
import {prisma} from "./db";
import {processInbox} from "./spokeInbox";
import {vancouverTodayKey,vancouverHour} from "./vancouverDate";
import {readStopEvidence,getSpokeTrackingUrl,deleteSpokeUnassignedStop,getSpokeConfig} from "./spoke";

export function dispatchProblem(d:Pick<ExternalDispatch,"status"|"holdState"|"workflowStep"|"needsReview"|"createdAt"|"submittedAt"|"scheduledDate"|"trackingLink"|"updatedAt">,now=new Date()){
 const today=vancouverTodayKey(now);
 const day=d.scheduledDate.toISOString().slice(0,10);
 if(d.holdState)return "Confirm withdrawal or physical return";
 if(d.needsReview||d.workflowStep==="CANCELLED_BUT_ACTIVE"||d.workflowStep==="CANCEL_CLEANUP_FAILED")return "Confirm stop with Anchor before replacement";
 if(["DELIVERED","CANCELLED"].includes(d.status))return null;
 if(d.status==="SCHEDULED"&&day<today)return "Missed release. Check for a replacement before rescheduling";
 if(day>today)return null;
 if(["DISPATCH_FAILED","DELIVERY_FAILED"].includes(d.status))return "Review failed delivery";
 if(day<today||vancouverHour(now)>=20)return "Incomplete at close. Contact Anchor";
 if(d.status==="SCHEDULED"&&vancouverHour(now)>=7)return "Scheduled release overdue";
 if((d.status==="STOP_CREATED"||d.status==="PENDING")&&+now-+d.updatedAt>120000)return "Interrupted send. Check Anchor";
 if(["SUBMITTED","WEBHOOK_RECEIVED","TRACKING_LINK_ADDED"].includes(d.status)&&+now-+(d.submittedAt??d.createdAt)>=3600000)return "Unallocated for 60 minutes. Contact Anchor";
 if(["ALLOCATED","IN_TRANSIT","DEPARTED"].includes(d.status)&&!d.trackingLink)return "Tracking link missing";
 return null;
}
export async function checkStop(d:ExternalDispatch,now=new Date()){
 const where={id:d.id,storeId:d.storeId,revision:d.revision};
 if(d.sendToken&&d.leaseUntil&&d.leaseUntil>now)return false;
 const withdrawn=d.holdState==="WITHDRAWAL_REQUESTED";
 if(withdrawn && d.status==="SCHEDULED" && !d.spokeStopId&&!d.sendToken&&d.workflowStep!=="SENDING"){
   return !!(await prisma.externalDispatch.updateMany({where,data:{status:"CANCELLED",resolvedAt:now,holdState:"HELD_UNSENT"}})).count;
 }
 if(withdrawn&&d.status==="SUBMITTED"&&d.spokeStopId?.startsWith("unassignedStops/")){
   const claimed=await prisma.externalDispatch.updateMany({where,data:{holdState:"WITHDRAWAL_UNCONFIRMED",needsReview:true}});
   if(!claimed.count)return false;
   await deleteSpokeUnassignedStop({...getSpokeConfig(),maxAttempts:1,timeoutMs:3500},{unassignedStopId:d.spokeStopId,idempotencyKey:d.idempotencyKey});
   return !!(await prisma.externalDispatch.updateMany({where:{id:d.id,status:"SUBMITTED",holdState:"WITHDRAWAL_UNCONFIRMED",revision:d.revision+1},data:{status:"CANCELLED",holdState:"WITHDRAWN",resolvedAt:now,needsReview:false}})).count;
 }
 if(withdrawn||d.holdState||d.status==="CANCELLED"||d.status==="DELIVERED")return false;
 if(d.status==="STOP_CREATED"&&d.spokeStopId){
  return !!(await prisma.externalDispatch.updateMany({where,data:{status:"SUBMITTED",submittedAt:now,leaseUntil:null,sendToken:null}})).count;
 }
 const evidence=await readStopEvidence(d.spokeStopId,d.idempotencyKey,d.patientId);
 if(!evidence?.id)return false;
 const missing=["PENDING","DISPATCH_FAILED","SCHEDULED"].includes(d.status);
 return !!(await prisma.externalDispatch.updateMany({where,data:{trackingLink:getSpokeTrackingUrl(evidence.trackingLink)??undefined,spokeStopId:evidence.id,
   ...(missing?{status:"SUBMITTED",submittedAt:now,sendToken:null,leaseUntil:null,needsReview:false,workflowStep:"RECONCILED"}:{})}})).count;
}
export async function sweep(now=new Date()){
 const deadline=Date.now()+48000;
 const waiting=await prisma.spokeInbox.findMany({where:{state:"PENDING",nextAttemptAt:{lte:now}},orderBy:{nextAttemptAt:"asc"},take:60});
 for(const item of waiting){
  if(Date.now()>deadline)break;
  try{await processInbox(item.fingerprint,item.payload)}catch{
    await prisma.spokeInbox.update({where:{fingerprint:item.fingerprint},data:{attempts:{increment:1},nextAttemptAt:new Date(+now+120000)}});
  }
 }
 // Close resolved monitoring incidents even when the stop is no longer in the sweep.
 await prisma.$executeRawUnsafe('UPDATE "Notification" n SET "resolvedAt"=now() FROM "ExternalDispatch" d WHERE n."incidentKey"=\'dispatch:\'||d.id AND n."storeId"=d."storeId" AND n."resolvedAt" IS NULL AND d.status IN (\'CANCELLED\',\'DELIVERED\') AND d."holdState" IS NULL AND NOT d."needsReview" AND d."resolvedAt" IS NOT NULL');
 const rows=await prisma.externalDispatch.findMany({where:{store:{isActive:true},provider:"SPOKE",AND:[{OR:[{status:{notIn:["CANCELLED","DELIVERED"]}},{needsReview:true},{holdState:{not:null}},{workflowStep:{in:["CANCEL_CLEANUP_FAILED","CANCELLED_BUT_ACTIVE"]}}]},{OR:[{nextCheckAt:null},{nextCheckAt:{lte:now}}]}]},orderBy:[{nextCheckAt:{sort:"asc",nulls:"first"}},{id:"asc"}],take:500});
 let reads=0;
 for(const row of rows){
  const stale=!!row.leaseUntil&&row.leaseUntil<=now || row.workflowStep==="SENDING"&&+now-+row.updatedAt>120000;
  const problem=stale?"Send interrupted. Verify the stop before replacement":dispatchProblem(row,now);
  const incidentKey="dispatch:"+row.id;
  if(problem){
    const message=problem+" · "+row.patientName+" · "+row.id;
    const old=await prisma.notification.findUnique({where:{incidentKey}});
    if(!old||old.message!==message||old.resolvedAt)await prisma.notification.upsert({where:{incidentKey},create:{storeId:row.storeId,incidentKey,message,type:"SPOKE_DISPATCH_STALLED"},update:{message,isRead:false,resolvedAt:null}});
  }else{
    await prisma.notification.updateMany({where:{incidentKey,resolvedAt:null},data:{resolvedAt:now}});
  }
  if(stale||row.holdState==="WITHDRAWAL_REQUESTED"||row.status==="STOP_CREATED"||row.status==="PENDING"&&problem||!row.trackingLink&&row.spokeStopId&&row.status!=="CANCELLED"){
    if(reads<10&&Date.now()<deadline){
      reads++;
      try{await checkStop(row,now)}catch{ /* Retry the read only. Never infer removal from 404. */ }
    }
  }
  // Bookkeeping must not increment the delivery revision or keep an expired send alive.
  await prisma.$executeRawUnsafe('UPDATE "ExternalDispatch" SET "nextCheckAt"=$1, "needsReview"= ("needsReview" OR $2) WHERE id=$3 AND revision=$4',new Date(+now+240000),stale,row.id,row.revision);
  if(Date.now()>deadline)break;
 }
 const pending=await prisma.spokeInbox.count({where:{state:"PENDING",receivedAt:{lte:new Date(+now-900000)}}});
 if(pending)console.warn("[Spoke] Unmatched event count",pending);
 return {examined:rows.length,reads,pending};
}

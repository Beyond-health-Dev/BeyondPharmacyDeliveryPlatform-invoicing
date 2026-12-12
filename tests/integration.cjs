// This suite never targets an application database or a real courier.
const assert = require('node:assert/strict')
const {PrismaClient}=require('@prisma/client')
const url=new URL(process.env.DATABASE_URL)
assert.equal(url.hostname,'127.0.0.1')
assert.equal(url.username,'delivery_test')
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL)
const db=global.prisma=new PrismaClient()
const { NextRequest }=require('next/server')
const authPath=require.resolve('../src/lib/auth.ts')
let user
require.cache[authPath]={id:authPath,filename:authPath,loaded:true,exports:{auth:async()=>user?{user}:null}}
const handler=(name)=>require('../src/app/api/[store]/'+name+'/route.ts')
const calls=[]
let response=()=>Response.json({id:'unassignedStops/'+calls.length})
global.fetch=async(...args)=>{calls.push(args);return response(...args)}
Object.assign(process.env,{SPOKE_API_KEY:'fake',SPOKE_API_BASE_URL:'http://127.0.0.1:1',SPOKE_WEBHOOK_SECRET:'fixture',SPOKE_PROVIDER_USER_IDS:'anchor',SPOKE_MAX_ATTEMPTS:'1'})
async function req(name,method,body,id,store='surrey',query=''){
 const r=await handler(name)[method](new NextRequest('http://localhost/'+query,{method,body:body===undefined?undefined:JSON.stringify(body)}),{params:Promise.resolve({store,id})})
 return {code:r.status,data:r.headers.get('content-type')?.includes('json')?await r.json():await r.text()}
}
async function main(){
 const constraints=await db.$queryRawUnsafe(`SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND indexname='Order_recurringOrderId_scheduledDate_key'`)
 assert.equal(constraints.length,1,'M25 uniqueness')
 const bcrypt=require('bcryptjs')
 const passwordHash=await bcrypt.hash('fictional-demo',4)
 for(const [id,slug] of [['S','surrey'],['A','abbotsford']]){
  await db.store.upsert({where:{id},create:{id,name:slug,slug},update:{}})
  for(const key of ['admin'+id,'d'+id,'second'+id,...(id==='S'?['anchor']:[])]){
   await db.user.upsert({where:{id:key},create:{id:key,name:key,email:key.toLowerCase()+'@example.invalid',storeId:id,passwordHash,role:key.startsWith('admin')?'PHARMACY_ADMIN':'DRIVER'},update:{}})
  }
  await db.deliveryZone.upsert({where:{id:'z'+id},create:{id:'z'+id,storeId:id,name:'Test',price:12},update:{}})
 }
  const admin=await db.user.findUniqueOrThrow({where:{id:'adminS'}})
 const driver=await db.user.findUniqueOrThrow({where:{id:'dS'}})
 user=admin
 for(const [route,method] of [['patients','GET'],['orders','GET'],['zones','POST'],['invoices','POST'],['notifications','GET'],['recurring/generate','POST'],['users','POST']]){
  const out=await req(route,method,undefined,undefined,'abbotsford')
  assert.ok([401,403].includes(out.code),'C02 '+route+' '+out.code)
 }
 const created=await req('users','POST',{name:'Limited',email:crypto.randomUUID()+'@example.invalid',password:'fictional-demo',role:'PHARMACY_ADMIN'})
 assert.equal((await db.user.findUniqueOrThrow({where:{id:created.data.id}})).storeId,'S','C03')
 assert.equal((await req('users','PATCH',{userId:'adminA',password:'not-for-live'})).code,404)
 assert.equal((await db.user.update({where:{id:created.data.id},data:{isActive:false}})).authVersion,1,'H22')
 user=driver
 assert.equal((await req('orders','GET')).code,401,'C01')
 user=admin
 const clock=require('../src/lib/cron.ts')
 const {dayStart,dateKey,dayOfWeek}=clock.getVancouverDeliveryDateInfo()
 const profile={storeId:'A',deliveryZoneId:'zA',patientName:'Test profile',deliveryAddress:'Example',deliveryCity:'Example',deliveryPostalCode:'V1V 1V1',activeDays:JSON.stringify([dayOfWeek]),createdById:'adminA',isOnHold:true,holdEnd:new Date(0)}
 const other=await db.recurringOrder.create({data:profile})
 assert.equal((await req('recurring/generate','POST')).code,200)
 assert.equal((await db.recurringOrder.findUniqueOrThrow({where:{id:other.id}})).isOnHold,true,'H01')
 assert.equal(calls.length,0)
 assert.equal((await clock.purgeOldInvoicedOrders()).success,true,'M26')
 // CHECKS
 console.log('PostgreSQL route checks passed')
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.$disconnect())

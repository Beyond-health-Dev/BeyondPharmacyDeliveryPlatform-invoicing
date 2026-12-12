import { NextResponse, type NextRequest } from "next/server";
import {auth} from "@/lib/auth";
import {resolveStore} from "@/lib/store";
import {deliveryVersion} from "@/lib/deliveryFeed";

export async function GET(_req:NextRequest,{params}:{params:Promise<{store:string}>}){
 const session=await auth();
 const user=session?.user;
 if(!user)return NextResponse.json({}, {status:401});
 const store=await resolveStore((await params).store);
 if(!store)return NextResponse.json({},{status:404});
 const driver=user.role==="DRIVER";
 if(driver?user.storeId!==store.id:user.role!=="PHARMACY_ADMIN"||!!user.storeId&&user.storeId!==store.id)return NextResponse.json({},{status:403});
 return NextResponse.json({version:await deliveryVersion(store.id,driver?user.id:"")},{headers:{"Cache-Control":"private, no-store"}});
}

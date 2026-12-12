"use client";
import {useCallback,useEffect,useState,useTransition} from "react";
import {useRouter} from "next/navigation";
import {useVisiblePoll} from "@/hooks/useVisiblePoll";

export default function DeliveryPoller({storeSlug,version}:{storeSlug:string;version:string}){
 const router=useRouter();
 const [pending,transition]=useTransition();
 const [offline,setOffline]=useState(false);
 const poll=useCallback(async(signal:AbortSignal)=>{
   if(pending)return;
   try{
    const response=await fetch("/api/"+storeSlug+"/delivery-version",{signal,cache:"no-store"});
    if([401,403,404].includes(response.status)){if(!signal.aborted)transition(()=>router.refresh());return false}
    if(!response.ok)throw Error();
    const current=await response.json();
    if(signal.aborted)return;
    setOffline(false);
    if(current.version!==version)transition(()=>router.refresh());
    return true;
   }catch{if(!signal.aborted||!document.hidden)setOffline(true);return false}
 },[pending,storeSlug,router,version]);
 useVisiblePoll(poll,15000,false);
 useEffect(()=>{
   const disconnect=()=>setOffline(true);
   window.addEventListener("offline",disconnect);
   return ()=>window.removeEventListener("offline",disconnect);
 },[]);
 return offline?<div role="status" className="bg-butter rounded-row px-4 py-3 mb-4 text-sm text-navy">Connection lost. Data may be outdated. Retrying...</div>:null;
}

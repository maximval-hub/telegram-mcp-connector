import { QueryClient } from "@tanstack/react-query";
import { demoRequest } from "./demo";
export const preview=import.meta.env.VITE_PREVIEW==="true";
let token="";
export const setToken=(v:string)=>{token=v;};
const API_BASE="__PORT_5000__".startsWith("__")?"":"__PORT_5000__";
export async function apiRequest(method:string,url:string,data?:unknown):Promise<Response>{
  const res=preview?await demoRequest(method,url,data):await fetch(`${API_BASE}${url}`,{
    method,headers:{"Content-Type":"application/json",...(token?{Authorization:`Bearer ${token}`}:{})},
    body:data===undefined?undefined:JSON.stringify(data),credentials:"omit",cache:"no-store",
  });
  if(!res.ok){const b=await res.json().catch(()=>({error:"NETWORK_ERROR"}));throw Error(b.error||"NETWORK_ERROR");}
  return res;
}
export const queryClient=new QueryClient({defaultOptions:{queries:{
  queryFn:async({queryKey})=>(await apiRequest("GET",queryKey[0] as string)).json(),
  retry:false,refetchOnWindowFocus:false},mutations:{retry:false}}});

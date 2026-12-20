import "dotenv/config";
import express from "express";
import helmet from "helmet";
import { createServer } from "node:http";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
const app=express(), server=createServer(app);
app.disable("x-powered-by");
app.use(helmet({contentSecurityPolicy:process.env.NODE_ENV==="production"?{
  directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],
    connectSrc:["'self'"],imgSrc:["'self'","data:"],fontSrc:["'self'"],
    frameAncestors:["'none'"],formAction:["'self'"],objectSrc:["'none'"]},
}:false}));
// /mcp parses its own (larger) JSON body after authentication; every other route keeps the 24 kB limit.
const jsonBody=express.json({limit:"24kb",inflate:false});
app.use((req,res,next)=>req.path==="/mcp"||req.path.startsWith("/mcp/")?next():jsonBody(req,res,next));
export const log=(text:string)=>console.log(text);
(async()=>{
  await registerRoutes(server,app);
  if(process.env.NODE_ENV==="production")serveStatic(app);
  else {const {setupVite}=await import("./vite");await setupVite(server,app);}
  server.listen(Number(process.env.PORT||5000),"0.0.0.0",()=>log("Personal Assistant ready"));
})().catch(()=>{console.error("Startup refused: check deployment configuration and persistent volume.");process.exit(1);});

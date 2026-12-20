// Runs the production bundle with random disposable secrets, no Telegram account.
const {randomBytes}=require("node:crypto"),{spawn}=require("node:child_process");
const {mkdtempSync,rmSync}=require("node:fs"),{tmpdir}=require("node:os"),assert=require("node:assert/strict");
(async()=>{
  const dir=mkdtempSync(`${tmpdir()}/tg-smoke-`),secret=randomBytes(32).toString("hex");
  const child=spawn(process.execPath,["dist/index.cjs"],{env:{...process.env,NODE_ENV:"production",PORT:"5012",
    ALLOW_LOCAL_HTTP:"true",APP_ORIGIN:"http://127.0.0.1:5012",DATA_DIR:dir,
    ADMIN_SECRET:secret,ASSISTANT_API_TOKEN:randomBytes(32).toString("hex"),
    DATA_KEY:randomBytes(32).toString("base64"),TDLIB_DATABASE_KEY:randomBytes(32).toString("hex"),
    TELEGRAM_API_ID:"",TELEGRAM_API_HASH:"",RENDER:""}});
  let logs="";child.stdout.on("data",x=>logs+=x);child.stderr.on("data",x=>logs+=x);
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("Startup timeout")),15000);
      child.on("exit",code=>{clearTimeout(timer);reject(Error(`Startup exited ${code}`));});
      child.stdout.on("data",x=>{if(String(x).includes("Personal Assistant ready")){clearTimeout(timer);resolve();}});
    });
    const base="http://127.0.0.1:5012";
    assert.equal((await fetch(base+"/healthz")).status,200);
    const page=await fetch(base);assert.match(page.headers.get("content-security-policy"),/frame-ancestors 'none'/);
    assert.match(await page.text(),/Personal Assistant/);
    const r=await fetch(base+"/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({secret})});
    assert.equal(r.status,200);const {token}=await r.json();
    const s=await(await fetch(base+"/api/status",{headers:{Authorization:`Bearer ${token}`}})).json();
    assert.equal(s.state,"notConfigured");assert.equal(s.sendingEnabled,false);
    assert.equal((await fetch(base+"/api/unipile/monitor")).status,401);
    const monitor=await(await fetch(base+"/api/unipile/monitor",{headers:{Authorization:`Bearer ${token}`}})).json();
    assert.equal(monitor.state,"DISABLED");assert.equal(monitor.autoRestart,false);
    assert.equal((await fetch(base+"/api/archive/messages")).status,401);
    const archive=await(await fetch(base+"/api/archive/status",{headers:{Authorization:`Bearer ${token}`}})).json();
    assert.equal(archive.state,"DISABLED");assert.equal(archive.initialImportDays,30);assert.equal(archive.retentionDays,90);
    assert.equal(logs.includes(secret),false);
    console.log("Production smoke PASS: boot, disk health, CSP, login, not-configured, sending disabled, no secret in logs");
  }finally{child.kill("SIGTERM");await new Promise(r=>child.on("exit",r));rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e.message);process.exitCode=1;});

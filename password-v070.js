'use strict';
(() => {
  const $=id=>document.getElementById(id);
  // Remove token fragment before loading any remote script. Never write tokens or passwords to storage.
  const params=new URLSearchParams(location.hash.slice(1));
  let recovery=params.get('type')==='recovery'&&params.get('access_token')&&params.get('refresh_token')?
    {access_token:params.get('access_token'),refresh_token:params.get('refresh_token')}:null;
  const linkError=params.has('error')||params.has('error_code');
  if(location.hash)history.replaceState(null,'',location.pathname+location.search);
  let config={};try{config=JSON.parse(localStorage.getItem('cv_mobile_cloud_config_v020'))||{};}catch{}
  $('project').value=config.url||'';$('key').value=config.key||'';
  let client=null, verified=false, busy=false;
  const msg=s=>$('authMessage').textContent=s;
  let scriptReady;
  function loadSdk(){return scriptReady||(scriptReady=new Promise((resolve,reject)=>{
    const s=document.createElement('script');s.src='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js';
    s.onload=resolve;s.onerror=reject;document.head.append(s);
  }));}
  function connection(){
    const url=$('project').value.trim().replace(/\/$/,'');const key=$('key').value.trim();
    if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)||!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))throw new Error('Enter the project URL and its publishable key.');
    return {url,key};
  }
  async function newClient(){
    if(!navigator.onLine)throw new Error('Internet connection required.');
    const {url,key}=connection();await loadSdk();
    return window.supabase.createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false,flowType:'implicit'}});
  }
  function showVerified(user){
    verified=true;$('verifiedAccount').textContent='Verified account: '+(user.email||'');
    $('requestPanel').classList.add('hidden');$('changePanel').classList.add('hidden');$('newPanel').classList.remove('hidden');
    $('project').disabled=true;$('key').disabled=true;msg('Enter and confirm a new password of at least 12 characters.');
  }
  async function run(fn){if(busy)return;busy=true;try{await fn();}catch(e){msg(e?.message||'Unable to complete account request.');}finally{busy=false;}}
  function recoveryIssuer(token){
    try{const b=token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');return JSON.parse(atob(b.padEnd(Math.ceil(b.length/4)*4,'='))).iss;}catch{return '';}
  }
  async function recover(){
    if(!recovery||verified)return;
    const {url}=connection();
    if(recoveryIssuer(recovery.access_token)!==url+'/auth/v1')throw new Error('This recovery link belongs to a different Supabase project. Verify your connection.');
    client=await newClient();const {data,error}=await client.auth.setSession(recovery);
    if(error||!data?.session||!data?.user)throw new Error('Recovery link unavailable or expired. Return to CV Mobile, reopen password management and request a new email.');
    recovery=null;showVerified(data.user);
  }
  if(linkError)msg('The recovery link is invalid or expired. Request a new email.');
  if(recovery){
    $('sendReset').textContent='Verify recovery link';
    msg('Recovery link received. Confirm your project connection to continue.');
    if(config.url&&config.key)run(recover);
  }
  $('sendReset').onclick=()=>run(async()=>{
    if(recovery){await recover();return;}
    const email=$('email').value.trim();if(!email)throw new Error('Enter your account email.');
    const c=await newClient();const redirectTo=new URL('reset-password.html',location.href).href;
    const {error}=await c.auth.resetPasswordForEmail(email,{redirectTo});
    if(error)throw new Error(error.status===429?'Email rate limit reached. Wait before requesting another link.':'Unable to send recovery email. Check the project, email and Auth settings.');
    msg('If the account exists, a recovery email was requested. Open the newest link. The redirect URL must be allowed in Supabase Authentication settings.');
  });
  $('verifyCurrent').onclick=()=>run(async()=>{
    if(recovery)throw new Error('Verify the recovery link above instead.');
    const email=$('changeEmail').value.trim(),password=$('oldPassword').value;$('oldPassword').value='';
    if(!email||!password)throw new Error('Enter current email and password.');
    client=await newClient();
    const {data,error}=await client.auth.signInWithPassword({email,password});
    if(error||!data?.user)throw new Error('Sign-in failed. Use your cloud credentials.');
    showVerified(data.user);
  });
  $('savePassword').onclick=()=>run(async()=>{
    if(!verified||!client)throw new Error('Verify the account first.');
    const password=$('newPassword').value,confirm=$('confirmPassword').value;
    if(password.length<12||password!==confirm)throw new Error('Passwords must match and be at least 12 characters.');
    $('newPassword').value='';$('confirmPassword').value='';
    const {error}=await client.auth.updateUser({password});
    if(error)throw new Error('Password change failed. Check Supabase password requirements or request a fresh recovery link.');
    await client.auth.signOut({scope:'local'}).catch(()=>{});verified=false;client=null;
    $('newPanel').classList.add('hidden');msg('Password updated successfully. Return to CV Mobile and sign in with the new password; reconnect your PC if prompted.');
  });
})();

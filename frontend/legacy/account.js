// Account links for the main page header: sign in / sign up, or the signed-in user, the admin page and sign out.
"use strict";
(function(){
  const box=document.getElementById("account");
  if(!box||location.protocol==="file:")return;
  const link=(text,href)=>Object.assign(document.createElement("a"),{href,textContent:text});
  fetch("/api/auth/me").then(r=>r.ok?r.json():{}).then(({user})=>{
    if(!user)return box.replaceChildren(link("Sign in","/login"),link("Sign up","/signup"));
    const name=document.createElement("span");
    name.textContent=user.username+" · "+user.role+(user.verified||user.role==="admin"?"":" · unverified");
    const out=link("Sign out","#");
    out.onclick=async e=>{e.preventDefault();await fetch("/api/auth/logout",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});location.reload();};
    box.replaceChildren(name,...(user.role==="admin"?[link("Users","/admin")]:[]),out);
  }).catch(()=>{});
})();

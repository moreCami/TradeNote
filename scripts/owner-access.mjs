// This is a same-origin bridge, never a public login bypass. Tailscale Serve
// provides the identity headers and rejects Funnel traffic on this listener.
export function ownerAllowed(req, env=process.env){
 const ip=req.socket?.remoteAddress, host=req.headers.host, origin=req.headers.origin;
 if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip)||typeof host!=='string')return false;
 if(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')return false;
 const local=['127.0.0.1:'+env.TRADENOTE_PORT,'localhost:'+env.TRADENOTE_PORT].includes(host);
 if(local)return env.TRADENOTE_OWNER_LOCAL==='true'&&origin==='http://'+host&&!req.headers['tailscale-user-login'];
 return !!env.TRADENOTE_OWNER_HOST&&host===env.TRADENOTE_OWNER_HOST&&origin==='https://'+host
   && !!env.TRADENOTE_OWNER_LOGIN&&req.headers['tailscale-user-login']===env.TRADENOTE_OWNER_LOGIN;
}

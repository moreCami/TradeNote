import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ownerAllowed} from './owner-access.mjs';
const env={TRADENOTE_PORT:'8086',TRADENOTE_OWNER_HOST:'private.example:8445',TRADENOTE_OWNER_LOGIN:'owner@example.com',TRADENOTE_OWNER_LOCAL:'true'};
const good={socket:{remoteAddress:'127.0.0.1'},headers:{host:env.TRADENOTE_OWNER_HOST,origin:'https://'+env.TRADENOTE_OWNER_HOST,'tailscale-user-login':env.TRADENOTE_OWNER_LOGIN,'sec-fetch-site':'same-origin'}};
test('owner on private proxy',()=>assert.equal(ownerAllowed(good,env),true));
test('reject wrong identity, missing origin, cross-site, public host, nonloopback',()=>{for(const h of [{'tailscale-user-login':'other'}, {'tailscale-user-login':undefined},{origin:undefined},{'sec-fetch-site':'cross-site'},{host:'public.example'}])assert.equal(ownerAllowed({...good,headers:{...good.headers,...h}},env),false);assert.equal(ownerAllowed({...good,socket:{remoteAddress:'10.0.0.1'}},env),false)});
test('local direct requires opt in and origin',()=>{const local={socket:good.socket,headers:{host:'localhost:8086',origin:'http://localhost:8086'}};assert.equal(ownerAllowed(local,env),true);assert.equal(ownerAllowed(local,{...env,TRADENOTE_OWNER_LOCAL:'false'}),false)});

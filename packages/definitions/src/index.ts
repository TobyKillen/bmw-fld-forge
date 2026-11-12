import { z } from 'zod';
import type { CafdIdentity, CodingFeature, CompatibilityResult, EcuIdentity, VehicleIdentity } from '@fdl-forge/shared';
const range=z.object({min:z.string().optional(),max:z.string().optional()});
export const codingFeatureSchema=z.object({id:z.string().min(1),name:z.string().min(1),description:z.string().optional(),compatibility:z.object({platforms:z.array(z.string()).optional(),ecu:z.string(),cafdId:z.string().regex(/^[0-9A-F]{8}$/i),cafdVersion:z.union([z.string(),range]).optional(),iLevel:range.optional()}),operations:z.array(z.object({group:z.string(),function:z.string(),storage:z.object({start:z.number().int().nonnegative(),end:z.number().int().nonnegative(),mask:z.number().int().min(0).max(255).optional()}).optional(),value:z.object({symbolic:z.string().optional(),raw:z.string().regex(/^[0-9A-F]+$/i).optional()})})).min(1),risk:z.enum(['low','medium','high']),source:z.object({name:z.string(),url:z.string().url().optional(),confidence:z.enum(['verified','community','experimental'])}).optional(),writable:z.literal(false)});
export const communityFeatures: CodingFeature[]=z.array(codingFeatureSchema).parse([
  {id:'auto-start-stop-memory',name:'Auto Start/Stop memory',description:'Remember the previous Auto Start/Stop selection.',compatibility:{platforms:['S18A'],ecu:'DME_BAC2',cafdId:'00002742'},operations:[{group:'3020',function:'TCM_MSA_MEMORY',value:{symbolic:'aktiv',raw:'01'}}],risk:'low',source:{name:'community-g20-cheat-sheet',confidence:'community'},writable:false},
  {id:'default-drive-mode',name:'Default drive mode',description:'Community mapping for the last user drive mode.',compatibility:{platforms:['S18A'],ecu:'BDC_BODY3',cafdId:'00007083'},operations:[{group:'3221',function:'FesPiaDefaultLastUserMode',value:{symbolic:'Comfort',raw:'04'}}],risk:'low',source:{name:'community-g20-cheat-sheet',confidence:'community'},writable:false},
]);
function nums(value:string):number[]{const core=value.replace(/^[A-Z]\d{2}[A-Z]-/,'');return (core.match(/\d+/g)??[]).map(Number)}
export function compareVersions(a:string,b:string){const aa=nums(a),bb=nums(b);for(let i=0;i<Math.max(aa.length,bb.length);i++){const d=(aa[i]??0)-(bb[i]??0);if(d)return Math.sign(d)}return 0}
function inRange(value:string|undefined,range:{min?:string;max?:string}|undefined){if(!range)return true;if(!value)return undefined;if(range.min&&compareVersions(value,range.min)<0)return false;if(range.max&&compareVersions(value,range.max)>0)return false;return true}
function cafdVersionMatches(cafd:CafdIdentity,requirement:CodingFeature['compatibility']['cafdVersion']){if(!requirement)return true;if(!cafd.version)return undefined;if(typeof requirement==='string')return cafd.version===requirement;return inRange(cafd.version,requirement)}
export function matchFeature(feature:CodingFeature,vehicle:VehicleIdentity,ecus:EcuIdentity[]):CompatibilityResult{
 const reasons:string[]=[];if(feature.compatibility.platforms&&!feature.compatibility.platforms.includes(vehicle.platform??''))reasons.push(`Platform ${vehicle.platform??'unknown'} is not allowed`);
 const ecu=ecus.find(x=>x.logicalName===feature.compatibility.ecu);if(!ecu)return {status:'unsupported',reasons:[...reasons,`ECU ${feature.compatibility.ecu} not present`]};
 const cafd=ecu.cafds.find(x=>x.id.toUpperCase()===feature.compatibility.cafdId.toUpperCase());if(!cafd)return {status:'unsupported',reasons:[...reasons,`CAFD ${feature.compatibility.cafdId} not present`],ecu};
 const cv=cafdVersionMatches(cafd,feature.compatibility.cafdVersion);if(cv===false)reasons.push(`CAFD version ${cafd.version} does not match`);if(cv===undefined)return {status:'unknown',reasons:[...reasons,'CAFD version unavailable'],ecu,cafd};
 const il=inRange(vehicle.iLevel,feature.compatibility.iLevel);if(il===false)reasons.push(`I-Level ${vehicle.iLevel} is outside the allowed range`);if(il===undefined)return {status:'unknown',reasons:[...reasons,'I-Level unavailable'],ecu,cafd};
 return {status:reasons.length?'unsupported':'supported',reasons:reasons.length?reasons:['Identity and declared constraints match'],ecu,cafd};
}
export function getFeature(id:string){return communityFeatures.find(x=>x.id===id)}

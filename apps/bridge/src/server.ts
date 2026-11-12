import { createBridge } from './app.js';
const port=Number(process.env.FDL_FORGE_BRIDGE_PORT??8787);const {app}=await createBridge();await app.listen({host:'127.0.0.1',port});

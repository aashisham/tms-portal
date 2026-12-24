// Test host: runs the function with the same limits as Supabase's hosted platform
// (256 MB memory, 2 s CPU, 150 s in total).
const envVars = Object.entries(Deno.env.toObject());
Deno.serve(async (req: Request) => {
  try {
    // @ts-ignore provided by Supabase's edge runtime
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: '/home/deno/functions/api', memoryLimitMb: 256, workerTimeoutMs: 150_000,
      cpuTimeSoftLimitMs: 1000, cpuTimeHardLimitMs: 2000, noModuleCache: false, forceCreate: false, envVars,
    });
    return await worker.fetch(req);
  } catch (e) {
    console.error('[host]', String(e));
    return Response.json({ error: 'worker failed: ' + e }, { status: 546 });
  }
});

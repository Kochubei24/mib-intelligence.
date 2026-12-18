import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const port = 3187;
const output = [];
const child = spawn("npx", ["nitro", "preview", "--host", "127.0.0.1", "--port", String(port)], {
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    NITRO_HOST: "127.0.0.1",
    NITRO_PORT: String(port),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

child.stdout.on("data", chunk => output.push(String(chunk)));
child.stderr.on("data", chunk => output.push(String(chunk)));

try {
  let response = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null) {
      throw new Error("Nitro preview exited before becoming ready");
    }
    try {
      response = await fetch("http://127.0.0.1:" + port + "/api/health");
      if (response.ok) break;
    } catch {}
    await delay(500);
  }

  if (!response?.ok) {
    throw new Error("Nitro preview health route did not return HTTP 200");
  }
  const health = await response.json();
  if (health?.ok !== true || health?.status !== "running") {
    throw new Error("Nitro preview returned an unexpected health response");
  }
  process.stdout.write("Nitro Vercel Node-handler smoke test passed.\n");
} catch (error) {
  process.stderr.write(output.join(""));
  throw error;
} finally {
  child.kill("SIGTERM");
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    delay(3000),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

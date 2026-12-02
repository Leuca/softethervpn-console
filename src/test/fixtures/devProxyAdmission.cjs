const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const webpack = require("webpack");
const DevServer = require("webpack-dev-server");
const { devServer } = require("../../../webpack.dev.js");

async function check() {
  const received = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push([req.method, req.url, body, req.headers["x-vpnadmin-password"]]);
    res.end("from upstream");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const compiler = webpack({
    mode: "development",
    entry: {},
    output: { path: process.cwd() },
    infrastructureLogging: { level: "none" },
    stats: "none",
  });
  const server = new DevServer(
    {
      ...devServer,
      port: 0,
      open: false,
      static: false,
      client: false,
      hot: false,
      webSocketServer: false,
      setupExitSignals: false,
      proxy: [{ ...devServer.proxy[0], target: `http://127.0.0.1:${upstream.address().port}` }],
    },
    compiler,
  );
  try {
    await server.start();
    const port = server.server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: "1", method: "GetServerInfo", params: {} });
    const headers = { origin, "content-type": "application/json", "sec-fetch-site": "same-origin" };
    const post = (path, h, method = "POST") =>
      fetch(origin + path, {
        method,
        headers: h,
        ...(method === "POST" ? { body } : {}),
        redirect: "manual",
      });
    for (const h of [headers, { origin, "content-type": "application/json; charset=UTF-8" }]) {
      assert.equal(await (await post("/api/", h)).text(), "from upstream");
    }
    assert.deepEqual(received, Array(2).fill(["POST", "/api/", body, "test-only"]));
    for (const [path, h, method] of [
      ["/api", headers],
      ["/api/GetServerInfo", headers],
      ["/api/?x=1", headers],
      ["/api/", headers, "GET"],
      ["/api/", headers, "OPTIONS"],
      ["/api/", { ...headers, "content-type": "text/plain" }],
      ["/api/", { "content-type": "application/json" }],
      ["/api/", { ...headers, origin: "null" }],
      ["/api/", { ...headers, origin: "https://example.test" }],
      ["/api/", { ...headers, origin: "http://127.0.0.1" }],
      ["/api/", { ...headers, origin: `http://localhost:${port}` }],
      ["/api/", { ...headers, "sec-fetch-site": "cross-site" }],
      [
        "/api/",
        {
          ...headers,
          origin: "https://example.test",
          "x-forwarded-host": "example.test",
          "x-forwarded-proto": "https",
        },
      ],
    ]) {
      const res = await post(path, h, method);
      await res.text();
      assert.equal(
        received.length,
        2,
        `Unexpected upstream request: ${method || "POST"} ${path} ${JSON.stringify(h)}`,
      );
    }
  } finally {
    await server.stop();
    await new Promise((resolve) => upstream.close(resolve));
    await new Promise((resolve, reject) => compiler.close((e) => (e ? reject(e) : resolve())));
  }
}
check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

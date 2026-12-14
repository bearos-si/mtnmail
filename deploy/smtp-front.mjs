import net from "node:net";
import os from "node:os";

// Public port 25 is accepted here and handed to Stalwart on localhost:2525.
// Stalwart stays limited to loopback, so it cannot open its own path to Brevo.
// Exim already owns 127.0.0.1:25, so this listens only on the host's other IPv4 addresses.
const upstreamPort = Number(process.env.MTNMAIL_SMTP_UPSTREAM ?? 2525);
const addresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((item) => item && item.family === "IPv4" && !item.internal)
  .map((item) => item.address);
if (!addresses.length) throw new Error("No public IPv4 address to accept SMTP on.");

function front(address) {
  const server = net.createServer((socket) => {
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    const close = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", close);
    upstream.on("error", close);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  server.on("error", (error) => {
    console.error(`SMTP front ${address}:25 failed`, error.message);
    process.exit(1);
  });
  server.listen(25, address);
}
for (const address of addresses) front(address);

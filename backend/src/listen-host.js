// The service is private to the machine unless the operator explicitly opts into LAN access.
function listenHost(args) {
  return args.includes("--lan") && !args.includes("--local") ? "0.0.0.0" : "127.0.0.1";
}
module.exports = { listenHost };

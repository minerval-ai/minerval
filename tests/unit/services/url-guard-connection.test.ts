import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import dns from "node:dns";
import { lookup } from "node:dns/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPublicBytes, isPrivateIp, UnsafeUrlError } from "../../../src/services/url-guard.js";

// What a connection opens to, as against what the first check saw: a name may
// answer differently the second time it is asked. The "inside" here is a
// server on this machine; no name is really looked up.
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

const answers = vi.mocked(lookup) as unknown as ReturnType<typeof vi.fn>;
const PUBLIC = [{ address: "8.8.8.8", family: 4 }];
const INSIDE = [{ address: "127.0.0.1", family: 4 }];

let server: Server;
let port: number;
let reached = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    reached++;
    res.end("internal");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  // The resolver a plain fetch would connect with, answering as the name does the second time.
  vi.spyOn(dns, "lookup").mockImplementation(((_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void) =>
    options.all ? cb(null, INSIDE) : cb(null, "127.0.0.1", 4)) as unknown as typeof dns.lookup);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise((done) => server.close(done));
});
beforeEach(() => {
  reached = 0;
  answers.mockReset();
});

describe("the connection a fetch opens", () => {
  it("is refused when the name answers with an inside address the second time (DNS rebinding)", async () => {
    answers.mockResolvedValueOnce(PUBLIC).mockResolvedValue(INSIDE);
    await expect(fetchPublicBytes(`http://rebind.test:${port}/`)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(answers).toHaveBeenCalledTimes(2);
    expect(reached).toBe(0);
  });

  it("is refused when any of the addresses it is given is inside", async () => {
    answers.mockResolvedValueOnce(PUBLIC).mockResolvedValue([...PUBLIC, ...INSIDE]);
    await expect(fetchPublicBytes(`http://mixed.test:${port}/`)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(reached).toBe(0);
  });
});

describe("isPrivateIp", () => {
  it("judges an IPv6 address by the IPv4 address it carries, however it is written", () => {
    for (const ip of [
      "::ffff:169.254.170.2",
      "::ffff:a9fe:aa02",
      "0:0:0:0:0:ffff:a9fe:aa02",
      "::a9fe:aa02",
      "::ffff:0:a9fe:aa02",
      "64:ff9b::a9fe:aa02",
      "64:ff9b:1::1",
      "2002:a9fe:aa02::1",
      "2001:0:1::1",
      "0:0:0:0:0:0:0:1",
      "fe80::1%eth0",
      "fec0::1",
      "fd00:ec2::23",
      "ff02::1",
      "not an address",
    ])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2606:4700:4700::1111", "8.8.8.8"])
      expect(isPrivateIp(ip), ip).toBe(false);
  });
});

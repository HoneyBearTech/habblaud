# Plan: remote-login-brake

## What Sean asked for

"Start the remote login brake job": the third item in the roadmap's list of changes worth bringing over from the
original project (upstream commit `4dac45a`).

## What we found

- **Anyone can keep the owner locked out.** With remote access on (phone login), wrong passwords slow down further
  tries: after 5 in a row, each new try waits 1 s, then 2 s, and so on up to 5 minutes. But that brake is one for
  everybody (`LoginThrottle` in `server/http/remote.ts`). Someone who can reach the login page can send one wrong
  password every few minutes and keep the brake on forever, so the owner's correct password is refused too. Only
  one password check runs at a time, for everyone.
- Upstream `4dac45a` fixes this:
  - **Per sender:** the brake counts wrong passwords per sending address (for IPv6, per /64 block: the shared
    first half of the address that one home or server gets, with billions of addresses inside it). One address's
    mistakes never slow down another.
  - **Overall ceiling:** about 60 wrong passwords in 5 minutes from all addresses together pause every login until
    the 5 minutes end, against guessing spread over many addresses.
  - **Limits:** at most 4 password checks run at once (each one uses a lot of memory on purpose), and the list of
    remembered addresses is capped at 1024, forgetting quiet ones after 30 minutes.
  - **Behind a reverse proxy:** every visitor seems to come from the proxy's address, so they'd all share one brake
    again. A new setting, `HABBLAUD_REMOTE_TRUST_PROXY=<the proxy's IP>`, makes Habblaud read the visitor's real
    address from the `X-Forwarded-For` header, but only on requests that really come from that proxy (anyone can
    write the header). With the same setting, a proxy that says the browser used HTTPS
    (`X-Forwarded-Proto: https`) makes the sign-in cookie HTTPS-only (`Secure`). The server logs which proxies it
    trusts and warns about entries that aren't IP addresses.
- None of it applies cleanly: upstream's texts, comments and tests are in Portuguese, and this fork's `remote.ts`
  changed in the last job (the signed-out list).
- In Docker, every visitor reaches Habblaud through Docker's own gateway address, so the brake stays shared there,
  as today. Upstream keeps the new setting for Node mode only, because trusting Docker's gateway would trust every
  visitor. We do the same.

## What we'll change

1. **Per-sender brake with an overall ceiling** (`server/http/remote.ts`, `LoginThrottle` and the login route):
   the behaviour above, with the same numbers as upstream. After 5 wrong passwords in a row from one address, that
   address's next try waits 1 s, then 2 s, doubling up to 5 minutes. 60 wrong passwords in 5 minutes from all
   addresses together pause every login until those 5 minutes end. At most 4 password checks run at once, and
   still only **one at a time per address**, counted as a wrong password from the moment it starts (so firing
   tries in parallel can't get around the brake, and one address can't take all 4 places). A try that would go
   over either limit is refused at once with "try again in N s". The list remembers at most 1024 addresses and
   forgets an address after 30 quiet minutes. A correct password clears that address and takes its try off the
   overall count. The sender's address is read when the request arrives, before its body is read. The comment
   above `LoginThrottle` that says the brake is global is rewritten.
   *Check:* tests in `server/http/remote.test.ts` (the existing brake tests updated):
   - one address's wrong passwords don't slow another;
   - an address is slowed after 5;
   - a second try from the same address while its first is still being checked is refused, without blocking
     other addresses;
   - a 5th parallel check from a 5th address is refused with "try again in 1 s";
   - the overall ceiling pauses everyone;
   - a correct password clears its address and the overall count;
   - quiet addresses are forgotten after 30 minutes;
   - the list never passes its cap and keeps blocked addresses longest;
   - IPv6 addresses in one /64 share a brake, however they are written (shortened or in full);
   - `::ffff:1.2.3.4` (how a server listening for both kinds of address writes an IPv4 address) counts as
     `1.2.3.4`.
2. **Trusted proxy setting** (`server/http/remote.ts`, `server/index.ts`): `HABBLAUD_REMOTE_TRUST_PROXY` (exact IP
   addresses, comma-separated). Each proxy adds the address it received from to the right end of
   `X-Forwarded-For`, and the visitor controls anything to the left. So, only for requests whose direct sender is
   in that list, Habblaud reads the header from the right and takes the first address that isn't a trusted proxy.
   Junk further left is ignored. If that first non-proxy entry is itself junk, or the header is empty or lists only
   proxies, the proxy's own address is used. All addresses (the direct sender, the header's entries and the
   setting's entries) are compared in one normal form (`::ffff:` removed, IPv6 lower-case and written one way).
   The sign-in and sign-out cookies get `Secure` when the port speaks HTTPS itself **or** a trusted proxy reports
   HTTPS (`X-Forwarded-Proto: https`); a proxy can add `Secure`, never remove it. Without the setting both
   headers are ignored. **In Docker the setting is ignored** (as the port and host already are), because there
   every visitor arrives from Docker's own gateway address, and trusting it would trust everyone. Start-up, with
   remote access on, logs the trusted proxies and warns about entries that aren't IP addresses. The
   configuration notes at the top of `remote.ts` mention the setting.
   *Check:* tests:
   - headers from an untrusted sender are ignored;
   - a forged left-hand address is ignored;
   - `X-Forwarded-For: junk, <real address>` uses the real address;
   - trailing trusted proxies are skipped;
   - the cookie gets `Secure` only through a trusted proxy reporting HTTPS, for sign-in and sign-out;
   - an HTTPS port keeps `Secure` whatever the proxy says;
   - the setting is ignored in Docker;
   - invalid entries are reported;
   - the existing test that checks `docker-compose.yml` passes every remote setting the server reads
     (`server/remote/remote.test.ts`) lists the new one as not passed to Docker.
3. **Texts and docs:** new log texts through `tr()` with Portuguese, Spanish and French translations. The READMEs
   (four languages) describe the per-address brake and the new setting: in the remote-access section, and as a
   new row in the settings table marked as set by hand and Node mode only (the `HABBLAUD_REMOTE_ALLOW` row, which
   says the other `HABBLAUD_REMOTE_*` settings are written by the setup, and the Docker summary below the table,
   are adjusted so they don't contradict it); `server/README.md` if it describes the brake; one "Unreleased" entry in
   `CHANGELOG.md` under "Security".
   *Check:* `npm run typecheck`, `npm test`, `npm run build`, `npm run i18n:check`.

## Who's on it

Engineer, QA, security review (two, since this is sign-in protection), independent audit, plain-English read of
the final report.

## Risks

- **Setting the proxy wrongly undoes the brake.** If `HABBLAUD_REMOTE_TRUST_PROXY` lists an address that isn't
  really your proxy (for example a whole home network's router), anyone sending through it can pick the address
  the brake sees. The docs say to list only the proxy's exact address as Habblaud sees it.
- **An attacker with many addresses** (a large IPv6 range or many machines) gets 5 free tries per address, up to
  the overall ceiling of about 60 per 5 minutes. That ceiling can still pause everyone's login, including the
  owner's, for up to 5 minutes at a time. That is the same trade-off upstream made, and much narrower than today's
  "one wrong password locks the owner out".
- **Docker and behind an untrusted proxy:** visitors still share one brake, as today.
- **More memory at the busiest moment:** each password check briefly uses about 32 MB on purpose (that's what
  makes guessing slow). Allowing 4 at once means up to about 128 MB for a moment, instead of 32 MB.
- **The brake lives in memory:** restarting Habblaud clears every address's wait and the overall count, as today.
- **Trusting a proxy on the same machine** (`127.0.0.1`) also trusts every other program on that machine that
  connects to the remote port: it could choose the address the brake sees. The docs say so.

## Out of scope

- The remaining upstream items (secret masking, the hook key) and the sign-out-list follow-up: later jobs.
- Passing the new setting into Docker (it would trust Docker's gateway, i.e. everyone).
- No release in this job.

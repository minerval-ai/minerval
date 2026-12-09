/**
 * SES bounces and complaints arrive through SNS (src/services/email-feedback-service.ts).
 * The endpoint is open to anyone, so a message is believed only when SNS's
 * signature checks out against a certificate on an SNS host, and it names the
 * configured topic. The key and certificate below are a fixture made for this
 * test (CN=sns.amazonaws.com, self-signed); they sign nothing anywhere else.
 */
import { createSign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addressesToSuppress,
  handleSnsMessage,
  isSnsCertUrl,
  snsStringToSign,
  verifySnsMessage,
  type SnsMessage,
} from "../../../src/services/email-feedback-service.js";

const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCUXE9LIIE98dc9
mBSSygH1aTotSk4qbLDyEbqJliZw79+zZEEmcjUkVOc7nzsyYHXYrGZaOJR5AHRq
gnU7OgiMjeC8XVHwomOODmQsNTEQctUOR8jiUi6tTrySNazXqiDKxAwXbxMiPyB+
tuyMEb4tElUeXZeOq5sSz83QcM6B1/0Fd0I+yaKXEoaT7PqO7FLKLw3lEEFF1eoA
4bnkbsd6WCru0yhm8wFGNhJr707QxbBJm+fhU7BJTUUb7GF1ztg/L1ptya4yS1wt
7j/4clhZ1nDs4H1SIDm+Hd9MhkTvEvKhB8b+noaN1eut3Le0TLY4a30AYEyWvYUM
Uh+oOB0lAgMBAAECggEAIgMRmJ8QkhNt7Wx+lvJhxZHEqRpmVhqJ7Ez9L0qxcGXF
qpo6x2YaYcRnKIeGKjPsAGrxohBjlWPxzHMxDg1tZU+nbHeWb+zClxAcjff50hQJ
XRc+6ge+NLQezgQpJl4V23ZbcUnhIJJJUFN+YlQ0/Z88zVPWiXo0+HiUbgtWhHSW
7OT7gEAP1BXKUMP10tItWO+Vc2F9kUNUgxFIgNP8Q6lqv3SI9fgaLe6MsbbyBnkV
s0uhlUfyV3LZLuEZlQLPAmcpS+1uvnlx4Sj/h3XsBzu7Kd+jeGOuN1K9vxLfUYSN
x5JlVWQo/MM1JqIzgj2pFCTmj2TSksZZfr+cySMCJwKBgQDD1PBdl19BeBqqew2n
sHJQuLoIc/pNlen5ql3M8hSFtEeIG/sOFENM2xtJwjWkdH0LvHW0JkS03XhO76qT
2QzYIl0lNMqByoykC4DCE2q8WyBeyCyKVkQEO0Lsn3EXPGVr0eBMDwFVEO11Qbmw
gtPic2gaMJpdCO2g84yLjvxgXwKBgQDB8YtgTQPSP3E0Gg90961RUonCa4plbPXz
9d/iCjljLzEHRQz3nWRdcWwQwiGJ5PV7ViI5vzT8MsHOxnQlI5Ip3wSy974dww+5
cdbbUb0Dde1y57c9hQ3o1hlnElEj18YIKniLSdOGEe0og9lQz37r83Yha4kkSZkx
FceWqJ5g+wKBgATVswF8hTuGjZH768BiGNBpXx5qTpmvw9EIJbyzlVIfu0xe9HnK
gkbZefj+NHjU72lkw7so3rVgamH4hMuVpj2Hy6jpfr5pk8NRDWK9O/tefJQaeQ8J
RjCcjfBtl0stkIty6Qi3rh69hj9I2h7DfBuxIbbT0FvPpp48pRGk/BIdAoGAeg5m
9fNiLUaKGw0vnyBk7mIwmrANiGl7nM6n2N0wYrCHfZjCYW+ng3tnVGCotNzodXeu
0IL6eKIFAPo6jEkHqtxVW8C44IgrdD0lyB94Ah6Mkp0r4EbFizx6/jgz4ofgdLEt
7hNHUQAlLjNUaBw+N4agWMYRqEm9ZHvdgX6bNlMCgYA0ZrNws4e57qx35knDo7uV
6rgdGuGIg2A/MCdtMhlS4K+tKN0mPGYOSGFIr+hDUqGQmBDqr0B6clrDBnrDilaw
KwBMmddMAWS7WlF+On31l111UAGRzm8qVp7i8Kt6BMO9IoW/JjqjJEeMjGVQD9++
sWy+2ya5foaq1DOC/UPQnA==
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIDGzCCAgOgAwIBAgIUE5SK3qyCKnBMLc3kfza/mN8QPXgwDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRc25zLmFtYXpvbmF3cy5jb20wIBcNMjYxMjA4MjIyODU4
WhgPMjEyNjExMTQyMjI4NThaMBwxGjAYBgNVBAMMEXNucy5hbWF6b25hd3MuY29t
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlFxPSyCBPfHXPZgUksoB
9Wk6LUpOKmyw8hG6iZYmcO/fs2RBJnI1JFTnO587MmB12KxmWjiUeQB0aoJ1OzoI
jI3gvF1R8KJjjg5kLDUxEHLVDkfI4lIurU68kjWs16ogysQMF28TIj8gfrbsjBG+
LRJVHl2XjqubEs/N0HDOgdf9BXdCPsmilxKGk+z6juxSyi8N5RBBRdXqAOG55G7H
elgq7tMoZvMBRjYSa+9O0MWwSZvn4VOwSU1FG+xhdc7YPy9abcmuMktcLe4/+HJY
WdZw7OB9UiA5vh3fTIZE7xLyoQfG/p6GjdXrrdy3tEy2OGt9AGBMlr2FDFIfqDgd
JQIDAQABo1MwUTAdBgNVHQ4EFgQUOSqQg99IZ5nBeJXWG6mWZ7yV7MYwHwYDVR0j
BBgwFoAUOSqQg99IZ5nBeJXWG6mWZ7yV7MYwDwYDVR0TAQH/BAUwAwEB/zANBgkq
hkiG9w0BAQsFAAOCAQEAMomzAwoNfO++M5KfZcU97LJBfvSXMdD6LkAR/d2Ve1eF
sQ7VnBZiv5MiKC4gqPnhFNj766kIWxR3l7hz4ZFfPIbi+xEMb8njSrGsyIa4eglQ
an7chl9grfRgxH7cVg2YkS52lF/pzbEkuGI9QJ75wh2hu3KHaPb2pWZBj1aCXk0N
ImabE1EG+asROH5PtBlDvcfPgjunYyCTglsRGGTfwLmo7q/XI6ILZD5NgXySBhPV
GdTTs23aoHLg9DaMgjMOfjVEl5iHTMKPmgSUIjqS5soIqYrXtuDwKKXJoZSt3wHg
o7r1d0VkQLvD1S/sE6XrtqQ7pw9x6q0we31laFZbOg==
-----END CERTIFICATE-----`;
const TOPIC = "arn:aws:sns:us-east-1:123456789012:minerval-email-feedback";
const CERT_URL = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem";
const getCert = async () => CERT;

function signed(m: Omit<SnsMessage, "Signature" | "SignatureVersion" | "SigningCertURL">, version: "1" | "2" = "2"): SnsMessage {
  const full = { ...m, SignatureVersion: version, SigningCertURL: CERT_URL, Signature: "" } as SnsMessage;
  const s = createSign(version === "2" ? "RSA-SHA256" : "RSA-SHA1");
  s.update(snsStringToSign(full), "utf8");
  return { ...full, Signature: s.sign(KEY, "base64") };
}

const confirmation = (topic = TOPIC) => ({
  Type: "SubscriptionConfirmation",
  MessageId: "m-1",
  TopicArn: topic,
  Message: "You have chosen to subscribe.",
  Timestamp: "2026-12-08T00:00:00.000Z",
  Token: "tok",
  SubscribeURL: "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=tok",
});

let before: string | undefined;
beforeAll(() => {
  before = process.env.EMAIL_SNS_TOPIC_ARN;
  process.env.EMAIL_SNS_TOPIC_ARN = TOPIC;
});
afterAll(() => {
  if (before === undefined) delete process.env.EMAIL_SNS_TOPIC_ARN;
  else process.env.EMAIL_SNS_TOPIC_ARN = before;
});

describe("which certificates are SNS's", () => {
  it("takes an https .pem on an SNS host and nothing else", () => {
    expect(isSnsCertUrl(CERT_URL)).toBe(true);
    expect(isSnsCertUrl("http://sns.us-east-1.amazonaws.com/x.pem")).toBe(false);
    expect(isSnsCertUrl("https://sns.us-east-1.amazonaws.com.evil.example/x.pem")).toBe(false);
    expect(isSnsCertUrl("https://evil.example/sns.us-east-1.amazonaws.com/x.pem")).toBe(false);
    expect(isSnsCertUrl("not a url")).toBe(false);
  });
});

describe("a message's signature", () => {
  it("is believed when it checks out, in either signature version", async () => {
    expect(await verifySnsMessage(signed(confirmation(), "2"), getCert)).toBe(true);
    expect(await verifySnsMessage(signed(confirmation(), "1"), getCert)).toBe(true);
  });

  it("is refused when the message was changed after signing", async () => {
    const m = signed(confirmation());
    expect(await verifySnsMessage({ ...m, SubscribeURL: "https://sns.us-east-1.amazonaws.com/?other" }, getCert)).toBe(false);
  });

  it("is refused when the certificate is fetched from anywhere but SNS", async () => {
    const m = { ...signed(confirmation()), SigningCertURL: "https://evil.example/cert.pem" };
    expect(await verifySnsMessage(m, getCert)).toBe(false);
  });
});

describe("handling a message", () => {
  it("follows a subscription confirmation for the configured topic", async () => {
    const followed: string[] = [];
    const r = await handleSnsMessage(signed(confirmation()), { getCert, confirm: async (u) => void followed.push(u) });
    expect(r.outcome).toBe("confirmed");
    expect(followed).toHaveLength(1);
  });

  it("refuses another topic, even signed", async () => {
    const followed: string[] = [];
    const r = await handleSnsMessage(signed(confirmation("arn:aws:sns:us-east-1:1:someone-else")), {
      getCert,
      confirm: async (u) => void followed.push(u),
    });
    expect(r.outcome).toBe("refused");
    expect(followed).toHaveLength(0);
  });

  it("refuses a confirmation whose link leaves SNS", async () => {
    const m = signed({ ...confirmation(), SubscribeURL: "https://evil.example/?Action=ConfirmSubscription" });
    const r = await handleSnsMessage(m, { getCert, confirm: async () => undefined });
    expect(r.outcome).toBe("refused");
  });
});

describe("what a notification suppresses", () => {
  it("is a hard bounce's recipients and a complaint's, and not a soft bounce's", () => {
    expect(
      addressesToSuppress({
        notificationType: "Bounce",
        bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "a@example.org", diagnosticCode: "550" }] },
      })
    ).toEqual([{ address: "a@example.org", reason: "hard bounce: 550" }]);
    expect(
      addressesToSuppress({
        notificationType: "Bounce",
        bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: "b@example.org" }] },
      })
    ).toEqual([]);
    expect(
      addressesToSuppress({ eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: "c@example.org" }] } })
    ).toEqual([{ address: "c@example.org", reason: "complaint" }]);
    expect(addressesToSuppress({ notificationType: "Delivery" })).toEqual([]);
  });
});

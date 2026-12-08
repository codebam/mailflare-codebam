import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-sns-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/lib/aws/sns-signature.ts")],
	outfile: join(dir, "sns.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "silent",
});
const { verifySnsSignature, isValidSigningCertUrl } = await import(pathToFileURL(join(dir, "sns.mjs")).href);

// openssl is not present on every host, so mint the self-signed test certificate
// in pure JS: encode a minimal X.509 DER and sign it with the generated key.
// Nothing here touches the network, and the key material stays in the temp dir.
const encodeLength = (len) => {
	if (len < 0x80) return Buffer.from([len]);
	const bytes = [];
	let n = len;
	while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
	return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
const derSeq = (...children) => tlv(0x30, Buffer.concat(children));
const derOid = (dotted) => {
	const parts = dotted.split(".").map(Number);
	const bytes = [parts[0] * 40 + parts[1]];
	for (let i = 2; i < parts.length; i += 1) {
		const chunk = [];
		let v = parts[i];
		do { chunk.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0);
		for (let j = 0; j < chunk.length - 1; j += 1) chunk[j] |= 0x80;
		bytes.push(...chunk);
	}
	return tlv(0x06, Buffer.from(bytes));
};
const derInteger = (value) => {
	const bytes = [];
	let v = BigInt(value);
	while (v > 0n) { bytes.unshift(Number(v & 0xffn)); v >>= 8n; }
	if ((bytes[0] & 0x80) !== 0) bytes.unshift(0x00);
	return tlv(0x02, Buffer.from(bytes));
};
const derUtcTime = (date) => {
	const pad = (n) => String(n).padStart(2, "0");
	const stamp = `${String(date.getUTCFullYear()).slice(2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
	return tlv(0x17, Buffer.from(stamp, "ascii"));
};
const derName = (cn) => derSeq(tlv(0x31, derSeq(derOid("2.5.4.3"), tlv(0x0c, Buffer.from(cn, "utf8")))));

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = Buffer.from(publicKey.export({ type: "spki", format: "der" }));
// sha256WithRSAEncryption. The certificate's own signature is never checked by
// the code under test (only its SubjectPublicKeyInfo is), but sign it anyway.
const algorithm = derSeq(derOid("1.2.840.113549.1.1.11"), tlv(0x05, Buffer.alloc(0)));
const now = new Date();
const validity = derSeq(derUtcTime(now), derUtcTime(new Date(now.getTime() + 2 * 86_400_000)));
const tbs = derSeq(
	tlv(0xa0, derInteger(2)), // [0] version 3
	derInteger(BigInt(`0x${randomBytes(8).toString("hex")}`)), // serial
	algorithm,
	derName("sns.test"), // issuer
	validity,
	derName("sns.test"), // subject
	spki,
);
const certSigner = createSign("RSA-SHA256");
certSigner.update(tbs);
const certificate = derSeq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0x00]), certSigner.sign(privateKey)])));
const toPem = (label, der) => `-----BEGIN ${label}-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;
writeFileSync(join(dir, "key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
writeFileSync(join(dir, "cert.pem"), toPem("CERTIFICATE", certificate));
const keyPem = readFileSync(join(dir, "key.pem"), "utf8");
const certPem = readFileSync(join(dir, "cert.pem"), "utf8");
const der = Buffer.from(certPem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "base64");
const loadCertificate = async () => der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength);

const base = { Type: "Notification", MessageId: "m-1", TopicArn: "arn:aws:sns:us-east-1:1:t", Message: "{}", Timestamp: new Date().toISOString(), SignatureVersion: "2", SigningCertURL: "https://sns.us-east-1.amazonaws.com/cert.pem" };
function sign(envelope, algorithm = "RSA-SHA256") {
	const signer = createSign(algorithm);
	signer.update(["Message", "MessageId", "Timestamp", "TopicArn", "Type"].map((key) => `${key}\n${envelope[key]}\n`).join(""));
	return signer.sign(keyPem, "base64");
}

test("accepts a correctly signed notification and rejects tampering", async () => {
	const envelope = { ...base, Signature: sign(base) };
	assert.equal(await verifySnsSignature(envelope, { loadCertificate }), true);
	assert.equal(await verifySnsSignature({ ...envelope, Message: "{\"x\":1}" }, { loadCertificate }), false);
	assert.equal(await verifySnsSignature({ ...envelope, TopicArn: "arn:other" }, { loadCertificate }), false);
});

test("accepts SignatureVersion 1 (SHA-1)", async () => {
	const v1 = { ...base, SignatureVersion: "1" };
	assert.equal(await verifySnsSignature({ ...v1, Signature: sign(v1, "RSA-SHA1") }, { loadCertificate }), true);
});

test("rejects stale timestamps, missing signatures and foreign certificate URLs", async () => {
	const old = { ...base, Timestamp: new Date(Date.now() - 3 * 86_400_000).toISOString() };
	assert.equal(await verifySnsSignature({ ...old, Signature: sign(old) }, { loadCertificate }), false);
	assert.equal(await verifySnsSignature(base, { loadCertificate }), false);
	for (const url of ["http://sns.us-east-1.amazonaws.com/c.pem", "https://evil.example/c.pem", "https://sns.us-east-1.amazonaws.com.evil.example/c.pem", "https://sns.us-east-1.amazonaws.com:8443/c.pem", "https://sns.us-east-1.amazonaws.com/c.txt"]) {
		assert.equal(isValidSigningCertUrl(url), false, url);
	}
	assert.equal(isValidSigningCertUrl("https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem"), true);
});

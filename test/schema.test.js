"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const schemaPath = path.join(__dirname, "..", "config.schema.json");
const config = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
const capture = config.schema.properties.signIn;
const PREFIX = "CognitoIdentityServiceProvider.4m0rp7oqarbrc3hn67ivvonba8.";

function fakeLocalStorage(values) {
  return {
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
  };
}

function runExtractScript(values) {
  return vm.runInNewContext(capture.extractScript, { localStorage: fakeLocalStorage(values) });
}

test("signIn is a web auth capture for the Daze portal", () => {
  assert.equal(capture.type, "web_auth_capture");
  assert.equal(capture.url, "https://webportal.dazeservice.com");
  assert.match(capture.successUrlContains, /webportal\.dazeservice\.com/);
  assert.ok(capture.extractScript.includes("refreshToken"));
  assert.ok(capture.extractScript.includes("accessToken"));
});

test("extractScript returns the stored Cognito tokens", () => {
  const result = runExtractScript({
    [`${PREFIX}LastAuthUser`]: "user@example.com",
    [`${PREFIX}user@example.com.refreshToken`]: "refresh-123",
    [`${PREFIX}user@example.com.accessToken`]: "access-456",
  });

  assert.deepEqual(JSON.parse(result), {
    refreshToken: "refresh-123",
    accessToken: "access-456",
  });
});

test("extractScript returns null when nobody is signed in", () => {
  assert.equal(runExtractScript({}), null);
  assert.equal(
    runExtractScript({ [`${PREFIX}LastAuthUser`]: "user@example.com" }),
    null,
  );
});

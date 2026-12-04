"use strict";

// The in-process LDAPS directory itself, as a server (review-05 §4).
//
// `tests/ldap/openldap-real-bind.test.js` proves the provider behaves correctly
// against it. This suite proves the thing it is proved against is not a stub:
// the refusals are the server's status codes, the search really evaluates
// filters and scopes, and the attribute selection is RFC 4511 rather than "send
// everything and hope". Without this, a directory that accepted every password
// and returned every entry would make the real-bind suite pass too.
//
// The defect it guards is specific and was real: ldapjs's object form of
// `res.send` lowercases the entry key and then compares it against the
// request's attribute names unchanged, so every camelCase attribute
// (`employeeNumber`, `employeeType`, `displayName`) came back as `[]` while the
// wire bytes were correct. A test that only asserted "a search returned one
// entry" would not have caught it.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { Client } = require("ldapts");
const { startDirectory } = require("../fixtures/ldap/in-process-directory");

const TLS = path.join(__dirname, "..", "fixtures", "mysql", "tls");
const ADMIN_DN = "cn=admin,dc=inprocess,dc=test";
const ADMIN_PASSWORD = "in-process-directory-password";
const BASE_DN = "dc=inprocess,dc=test";

const DIRECTORY = { value: null };

test.before(async () => {
  DIRECTORY.value = await startDirectory({
    baseDn: BASE_DN,
    adminDn: ADMIN_DN,
    adminPassword: ADMIN_PASSWORD,
    certificate: fs.readFileSync(path.join(TLS, "server-cert.pem"), "utf8"),
    key: fs.readFileSync(path.join(TLS, "server-key.pem"), "utf8")
  });
});

test.after(async () => {
  if (DIRECTORY.value) await DIRECTORY.value.close();
});

function client() {
  return new Client({
    url: DIRECTORY.value.url,
    connectTimeout: 5000,
    timeout: 10000,
    tlsOptions: { ca: fs.readFileSync(path.join(TLS, "ca.pem"), "utf8"), rejectUnauthorized: true }
  });
}

async function withAdmin(work) {
  const connection = client();
  await connection.bind(ADMIN_DN, ADMIN_PASSWORD);
  try {
    return await work(connection);
  } finally {
    await connection.unbind();
  }
}

/** A fresh subtree per test, so one test's writes cannot make another pass. */
async function seed(connection, name) {
  const root = `ou=${name},${BASE_DN}`;
  await connection.add(root, { objectClass: ["top", "organizationalUnit"], ou: name });
  await connection.add(`ou=people,${root}`, { objectClass: ["top", "organizationalUnit"], ou: "people" });
  await connection.add(`ou=groups,${root}`, { objectClass: ["top", "organizationalUnit"], ou: "groups" });
  return root;
}

test("the directory serves real TLS: a client that verifies the chain connects, and one that does not trust it does not", async () => {
  const url = DIRECTORY.value.url;
  assert.match(url, /^ldaps:\/\/localhost:\d+$/, "the directory must be LDAPS, not plaintext");
  await withAdmin(async (connection) => {
    assert.equal((await connection.search(BASE_DN, { scope: "base", filter: "(objectClass=*)", attributes: ["objectClass"] })).searchEntries.length, 1);
  });
  // The same connection with verification on and no CA must fail: a directory
  // that accepted any certificate would make the suite's TLS settings vacuous.
  const untrusting = new Client({ url, connectTimeout: 5000, timeout: 5000, tlsOptions: { rejectUnauthorized: true } });
  await assert.rejects(() => untrusting.bind(ADMIN_DN, ADMIN_PASSWORD));
  await untrusting.unbind().catch(() => {});
});

test("a bind is decided by the entry's own password", async () => {
  await withAdmin(async (connection) => {
    const root = await seed(connection, "bind");
    await connection.add(`uid=user,ou=people,${root}`, {
      objectClass: ["top", "inetOrgPerson"],
      uid: "user",
      cn: "User",
      sn: "User",
      userPassword: "correct-password"
    });

    const good = client();
    await good.bind(`uid=user,ou=people,${root}`, "correct-password");
    await good.unbind();

    const bad = client();
    await assert.rejects(
      () => bad.bind(`uid=user,ou=people,${root}`, "not-the-password"),
      (error) => {
        assert.equal(error.code, 49, `a wrong password must be refused with invalidCredentials, got ${error.code}`);
        return true;
      }
    );
    await bad.unbind().catch(() => {});
  });
});

test("an empty password is an unauthenticated bind the server accepts, so refusing it is the provider's job", async () => {
  // RFC 4513 §5.1.2: a bind with a DN and no password is an *unauthenticated
  // bind*. Servers may accept it (OpenLDAP `allow bind_anon_cred`, Active
  // Directory by default). This directory accepts it on purpose: if it refused
  // the empty password itself, a regression that deleted the provider's
  // empty-password pre-check would still pass the real-bind suite because the
  // directory refused on the provider's behalf. The assertion here records that
  // the danger is real — the wire accepts the bind — and that the provider must
  // be the thing that says no.
  await withAdmin(async (connection) => {
    const root = await seed(connection, "empty-bind");
    await connection.add(`uid=user,ou=people,${root}`, {
      objectClass: ["top", "inetOrgPerson"],
      uid: "user",
      cn: "User",
      sn: "User",
      userPassword: "correct-password"
    });

    const unauthenticated = client();
    await unauthenticated.bind(`uid=user,ou=people,${root}`, "");
    // Being bound, it can read just as the real user could — which is exactly
    // why the provider's pre-check, not the directory, must refuse this.
    const result = await unauthenticated.search(`uid=user,ou=people,${root}`, {
      scope: "base",
      filter: "(objectClass=*)",
      attributes: ["uid"]
    });
    assert.equal(result.searchEntries.length, 1);
    await unauthenticated.unbind();
  });
});

test("an unbound connection cannot read, so the service-account bind is a precondition", async () => {
  const anonymous = client();
  await assert.rejects(
    () => anonymous.search(BASE_DN, { scope: "base", filter: "(objectClass=*)", attributes: ["objectClass"] }),
    (error) => {
      assert.equal(error.code, 50, `an anonymous search must be insufficientAccessRights, got ${error.code}`);
      return true;
    }
  );
  await anonymous.unbind().catch(() => {});
});

test("search enforces a client-requested sizeLimit, which is how ambiguity is detected", async () => {
  // The provider uses `sizeLimit: 2` to prove a lookup matched at most one
  // entry. A directory that ignored the limit would make every duplicate-name
  // account look unique.
  await withAdmin(async (connection) => {
    const root = await seed(connection, "sizelimit");
    for (const uid of ["one", "two", "three"]) {
      await connection.add(`uid=${uid},ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid, cn: uid, sn: uid });
    }
    const result = await connection.search(`ou=people,${root}`, {
      scope: "sub",
      filter: "(objectClass=*)",
      attributes: ["uid"],
      sizeLimit: 2
    });
    assert.equal(result.searchEntries.length, 2, "the server must send at most sizeLimit entries");
  });
});

test("search honours scope: base returns one entry, one level returns children only, subtree returns all", async () => {
  await withAdmin(async (connection) => {
    const root = await seed(connection, "scope");
    await connection.add(`uid=a,ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid: "a", cn: "A", sn: "A" });
    await connection.add(`uid=b,ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid: "b", cn: "B", sn: "B" });

    const base = await connection.search(`ou=people,${root}`, { scope: "base", filter: "(objectClass=*)", attributes: ["ou"] });
    assert.equal(base.searchEntries.length, 1);

    const one = await connection.search(root, { scope: "one", filter: "(objectClass=*)", attributes: ["objectClass"] });
    assert.deepEqual(one.searchEntries.map((entry) => entry.dn).sort(), [`ou=groups,${root}`, `ou=people,${root}`].sort());

    const sub = await connection.search(root, { scope: "sub", filter: "(objectClass=*)", attributes: ["objectClass"] });
    assert.equal(sub.searchEntries.length, 5, "the root, two OUs and the two users under people");
  });
});

test("search evaluates the filter, including the escaped values an injected username produces", async () => {
  await withAdmin(async (connection) => {
    const root = await seed(connection, "filter");
    for (const uid of ["alice", "alice2"]) {
      await connection.add(`uid=${uid},ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid, cn: uid, sn: uid });
    }
    const search = async (filter) =>
      (await connection.search(`ou=people,${root}`, { scope: "sub", filter, attributes: ["uid"] })).searchEntries.map((entry) => entry.uid).sort();

    assert.deepEqual(await search("(uid=alice)"), ["alice"], "an equality filter selects exactly the matching entry");
    // Unescaped, this is a substring match on both entries; escaped it is an
    // exact match for a username that does not exist. The distinction is what
    // makes the injection assertion in the real-bind suite meaningful.
    assert.deepEqual(await search("(uid=alice*)"), ["alice", "alice2"]);
    assert.deepEqual(await search("(uid=alice\\2a)"), []);
    assert.deepEqual(await search("(uid=*)"), ["alice", "alice2"], "presence selects both");
    assert.deepEqual(await search("(uid=nobody)"), []);
    // An OR that an unescaped injection would have produced selects everything,
    // which is why the escaped form must not.
    assert.deepEqual(await search("(|(uid=alice)(uid=*))"), ["alice", "alice2"]);
  });
});

test("the response carries the attributes that were asked for, in their original casing", async () => {
  await withAdmin(async (connection) => {
    const root = await seed(connection, "attributes");
    await connection.add(`uid=carol,ou=people,${root}`, {
      objectClass: ["top", "inetOrgPerson"],
      uid: "carol",
      cn: "Carol",
      sn: "Example",
      employeeNumber: "1003",
      employeeType: "active",
      displayName: "Carol Example",
      mail: "carol@inprocess.test",
      userPassword: "carol-password"
    });

    const [entry] = (
      await connection.search(`ou=people,${root}`, {
        scope: "sub",
        filter: "(uid=carol)",
        attributes: ["uid", "employeeNumber", "employeeType", "displayName", "mail"]
      })
    ).searchEntries;

    // Every camelCase attribute must arrive. This is the ldapjs defect: with
    // the object form of `res.send` all four of these came back as `[]`.
    assert.equal(entry.employeeNumber, "1003");
    assert.equal(entry.employeeType, "active");
    assert.equal(entry.displayName, "Carol Example");
    assert.equal(entry.mail, "carol@inprocess.test");
    assert.equal(entry.uid, "carol");
    // A credential is not a profile attribute: it must not be returned just
    // because the entry has one.
    assert.equal(entry.userPassword, undefined);
  });
});

test("a modification is visible to the next read, in both directions", async () => {
  const { Change, Attribute } = require("ldapts");
  await withAdmin(async (connection) => {
    const root = await seed(connection, "modify");
    await connection.add(`uid=dave,ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid: "dave", cn: "Dave", sn: "Dave" });
    const groupDn = `cn=team,ou=groups,${root}`;
    await connection.add(groupDn, { objectClass: ["top", "groupOfNames"], cn: "team", member: [`uid=dave,ou=people,${root}`] });
    const members = async () =>
      (await connection.search(`ou=groups,${root}`, { scope: "sub", filter: `(member=uid=dave,ou=people,${root})`, attributes: ["cn"] })).searchEntries.length;

    assert.equal(await members(), 1);
    await connection.modify(groupDn, [
      new Change({ operation: "delete", modification: new Attribute({ type: "member", values: [`uid=dave,ou=people,${root}`] }) })
    ]);
    assert.equal(await members(), 0, "the deletion must be visible to the next search");
    await connection.modify(groupDn, [
      new Change({ operation: "add", modification: new Attribute({ type: "member", values: [`uid=dave,ou=people,${root}`] }) })
    ]);
    assert.equal(await members(), 1, "and so must the addition");
  });
});

test("a delete refuses a non-leaf and reports a missing entry, rather than pretending either succeeded", async () => {
  await withAdmin(async (connection) => {
    const root = await seed(connection, "delete");
    await connection.add(`uid=eve,ou=people,${root}`, { objectClass: ["top", "inetOrgPerson"], uid: "eve", cn: "Eve", sn: "Eve" });

    await assert.rejects(
      () => connection.del(`ou=people,${root}`),
      (error) => {
        assert.equal(error.code, 66, `a non-leaf delete is notAllowedOnNonLeaf, got ${error.code}`);
        return true;
      }
    );
    await connection.del(`uid=eve,ou=people,${root}`);
    await assert.rejects(
      () => connection.del(`uid=eve,ou=people,${root}`),
      (error) => {
        assert.equal(error.code, 32, `deleting a missing entry is noSuchObject, got ${error.code}`);
        return true;
      }
    );
  });
});

"use strict";

// Fixture repository for catalog tests. It only exposes the targeted read
// interface the catalog is allowed to use (no full Store scan) and returns
// defensive copies of the dataset records.

const fs = require("node:fs");
const path = require("node:path");

function loadDataset(name = "basic") {
  const file = path.join(__dirname, "datasets", `${name}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createFixtureRepository(dataset, options = {}) {
  const calls = {
    getConsumer: 0,
    getCredential: 0,
    listCredentials: 0,
    listBindings: 0,
    getApi: 0,
    getActiveRelease: 0
  };
  const delays = options.delays || {};

  async function pause(key) {
    const ms = delays[key];
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const repository = {
    async getConsumer(id) {
      calls.getConsumer += 1;
      await pause("getConsumer");
      const record = dataset.consumers.find((consumer) => consumer.id === id);
      return record ? clone(record) : null;
    },
    async getApi(id) {
      calls.getApi += 1;
      await pause("getApi");
      const record = dataset.apis.find((api) => api.id === id);
      return record ? clone(record) : null;
    },
    async getCredential(id) {
      calls.getCredential += 1;
      await pause("getCredential");
      const record = dataset.credentials.find((credential) => credential.id === id);
      return record ? clone(record) : null;
    },
    async listBindings({ consumerId }) {
      calls.listBindings += 1;
      await pause("listBindings");
      return dataset.bindings.filter((binding) => binding.consumerId === consumerId).map(clone);
    },
    async getActiveRelease(apiId) {
      calls.getActiveRelease += 1;
      await pause("getActiveRelease");
      const record = dataset.releases.find((release) => release.apiId === apiId);
      return record ? clone(record) : null;
    }
  };

  if (options.withCredentialList !== false) {
    repository.listCredentials = async (consumerId) => {
      calls.listCredentials += 1;
      await pause("listCredentials");
      return dataset.credentials.filter((credential) => credential.consumerId === consumerId).map(clone);
    };
  }

  return { repository, calls, dataset };
}

module.exports = { loadDataset, createFixtureRepository };

function createObjectStorageAdapter({ client, clientOwnsDownloadedBuffers = false } = {}) {
  if (typeof clientOwnsDownloadedBuffers !== "boolean") {
    throw new TypeError("object storage requires explicit download ownership");
  }
  for (const method of ["getObject", "headObject", "putObject"]) {
    if (!client || typeof client[method] !== "function") {
      throw new TypeError("object storage requires a complete private client");
    }
  }

  function key(value) {
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > 512 ||
      value.trim() !== value ||
      value.startsWith("/") ||
      value.includes("..") ||
      /[\u0000-\u001f\u007f-\u009f\\]/u.test(value)
    ) {
      throw new TypeError("object storage requires a canonical private key");
    }
    return value;
  }

  return Object.freeze({
    async putPrivateFile({ objectKey, filePath, ownedDirectory, byteSize, sha256,
      contentType, metadata = {}, ifAbsent = true, signal } = {}) {
      if (typeof client.putFile !== "function" || typeof contentType !== "string" || contentType.trim() === "" ||
          !metadata || typeof metadata !== "object" || Array.isArray(metadata) || typeof ifAbsent !== "boolean") {
        throw new TypeError("object storage requires a private file client");
      }
      return client.putFile({ key: key(objectKey), filePath, ownedDirectory, byteSize, sha256, contentType,
        metadata: Object.freeze({ ...metadata }), visibility: "private", ifNoneMatch: ifAbsent ? "*" : null, signal });
    },
    async getPrivateObjectToFile({ objectKey, filePath, ownedDirectory, expectedByteSize, expectedSha256, signal } = {}) {
      if (typeof client.getObjectToFile !== "function") throw new TypeError("object storage requires a private file client");
      return client.getObjectToFile({ key: key(objectKey), filePath, ownedDirectory, expectedByteSize, expectedSha256, signal });
    },
    async putPrivateObject({ objectKey, body, contentType, metadata = {}, ifAbsent = false } = {}) {
      if (
        !Buffer.isBuffer(body) ||
        typeof contentType !== "string" ||
        contentType.trim() === "" ||
        !metadata ||
        typeof metadata !== "object" ||
        Array.isArray(metadata) || typeof ifAbsent !== "boolean"
      ) {
        throw new TypeError("object storage requires a private object payload");
      }
      return client.putObject({
        key: key(objectKey),
        body,
        contentType,
        metadata: Object.freeze({ ...metadata }),
        visibility: "private",
        ...(ifAbsent ? { ifNoneMatch: "*" } : {}),
      });
    },
    async headPrivateObject({ objectKey } = {}) {
      return client.headObject({ key: key(objectKey) });
    },
    async getPrivateObject({ objectKey } = {}) {
      const result = await client.getObject({ key: key(objectKey) });
      if (!result || !Buffer.isBuffer(result.body)) {
        throw new Error("The private object response is invalid.");
      }
      // Only the staging composition opts in for its private, stateless S3
      // client, which allocates a fresh unshared download on every GET. Other
      // clients retain the defensive copy protecting shared/cached buffers.
      return Object.freeze({ ...result, body: clientOwnsDownloadedBuffers ? result.body : Buffer.from(result.body) });
    },
  });
}

module.exports = { createObjectStorageAdapter };

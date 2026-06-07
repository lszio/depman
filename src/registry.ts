import { createHash } from "crypto";

function normalizeUrl(url: string): string {
  let clean = url.trim();
  if (!clean.endsWith("/")) {
    clean += "/";
  }
  return clean;
}

function getAuthHeader(token?: string): Record<string, string> {
  if (!token) return {};
  
  const trimmed = token.trim();
  if (trimmed.startsWith("Bearer ") || trimmed.startsWith("Basic ")) {
    return { "Authorization": trimmed };
  }
  return { "Authorization": `Bearer ${trimmed}` };
}

/**
 * Fetches full metadata for a package from a registry.
 * Returns null if the package does not exist (e.g. 404).
 */
export async function fetchMetadata(
  registryUrl: string,
  packageName: string,
  token?: string
): Promise<any | null> {
  const normalizedRegistry = normalizeUrl(registryUrl);
  // Encode scoped package name correctly (e.g. @types/bun -> @types%2Fbun)
  const encodedName = packageName.replace("/", "%2F");
  const url = `${normalizedRegistry}${encodedName}`;

  try {
    const response = await fetch(url, {
      headers: {
        "Accept": "application/json",
        ...getAuthHeader(token),
      },
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Registry responded with status ${response.status}`);
    }

    return await response.json();
  } catch (e) {
    return null;
  }
}

/**
 * Gets a sorted list of versions available for a package in the registry.
 */
export async function getPackageVersions(
  registryUrl: string,
  packageName: string,
  token?: string
): Promise<string[]> {
  const metadata = await fetchMetadata(registryUrl, packageName, token);
  if (!metadata || !metadata.versions) {
    return [];
  }
  // Sort versions (simple sort, or semver sort)
  return Object.keys(metadata.versions).sort((a, b) => {
    // Basic semver comparisons without external library
    const parse = (v: string) => v.split(".").map(n => parseInt(n, 10) || 0);
    const av = parse(a);
    const bv = parse(b);
    for (let i = 0; i < 3; i++) {
      if ((av[i] || 0) > (bv[i] || 0)) return 1;
      if ((av[i] || 0) < (bv[i] || 0)) return -1;
    }
    return a.localeCompare(b);
  });
}

/**
 * Downloads a package version tarball from official registry and publishes it to a local registry.
 */
export async function syncVersion(
  srcRegistryUrl: string,
  destRegistryUrl: string,
  destToken: string,
  packageName: string,
  version: string,
  logCallback: (msg: string) => void
): Promise<void> {
  logCallback(`Fetching metadata for ${packageName} from source registry...`);
  const srcMetadata = await fetchMetadata(srcRegistryUrl, packageName);
  if (!srcMetadata) {
    throw new Error(`Package ${packageName} not found on source registry.`);
  }

  const verManifest = srcMetadata.versions?.[version];
  if (!verManifest) {
    throw new Error(`Version ${version} of ${packageName} not found on source registry.`);
  }

  const tarballUrl = verManifest.dist?.tarball;
  if (!tarballUrl) {
    throw new Error(`No tarball URL found for ${packageName}@${version} on source registry.`);
  }

  logCallback(`Downloading tarball from ${tarballUrl}...`);
  const tarballResponse = await fetch(tarballUrl);
  if (!tarballResponse.ok) {
    throw new Error(`Failed to download tarball: HTTP ${tarballResponse.status}`);
  }

  const arrayBuffer = await tarballResponse.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  logCallback(`Downloaded ${buffer.length} bytes.`);

  // Calculate SHA-1 shasum (needed for registry publish)
  const shasum = createHash("sha1").update(buffer).digest("hex");

  // Determine standard attachment filename
  const attachmentFilename = packageName.includes("/") 
    ? `${packageName.split("/")[1]}-${version}.tgz`
    : `${packageName}-${version}.tgz`;

  // Clone manifest and customize for local publish
  const localVerManifest = JSON.parse(JSON.stringify(verManifest));
  if (!localVerManifest.dist) {
    localVerManifest.dist = {};
  }
  
  const normalizedDest = normalizeUrl(destRegistryUrl);
  localVerManifest.dist.tarball = `${normalizedDest}${packageName}/-/${attachmentFilename}`;
  localVerManifest.dist.shasum = shasum;

  // Prepare publish JSON payload
  const publishPayload = {
    _id: packageName,
    name: packageName,
    description: srcMetadata.description || "",
    "dist-tags": {
      latest: version, // Sync sets the synced version as latest tag
    },
    versions: {
      [version]: localVerManifest,
    },
    _attachments: {
      [attachmentFilename]: {
        content_type: "application/octet-stream",
        data: buffer.toString("base64"),
        length: buffer.length,
      },
    },
  };

  logCallback(`Publishing ${packageName}@${version} to destination registry...`);
  const encodedName = packageName.replace("/", "%2F");
  const destPublishUrl = `${normalizedDest}${encodedName}`;

  const response = await fetch(destPublishUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...getAuthHeader(destToken),
    },
    body: JSON.stringify(publishPayload),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Publish failed: HTTP ${response.status} - ${text}`);
  }

  logCallback(`Successfully synced ${packageName}@${version}!`);
}

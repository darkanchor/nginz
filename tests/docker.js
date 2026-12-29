import { spawnSync } from "bun";

let cachedCommand;

// Use the current user's Docker access, with the existing noninteractive sudo
// fallback used by the ACME fixtures. Never require a password prompt in tests.
export function dockerCommand() {
  if (cachedCommand) return cachedCommand;
  const failures = [];
  for (const command of [["docker"], ["sudo", "-n", "docker"]]) {
    try {
      const result = spawnSync([...command, "info", "--format", "{{.ServerVersion}}"], {
        stdout: "pipe", stderr: "pipe", timeout: 5000,
      });
      if (result.exitCode === 0) {
        cachedCommand = command;
        return cachedCommand;
      }
      failures.push(command.join(" ") + ": " + result.stderr.toString().trim());
    } catch (error) {
      failures.push(command.join(" ") + ": " + error.message);
    }
  }
  throw new Error("Docker is not accessible to the test user:\n" + failures.join("\n"));
}

function inspect(type, name, field) {
  const result = spawnSync([...dockerCommand(), type, "inspect", "--format", field, name], {
    timeout: 5000,
  });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

// A previously provisioned fixture may use a mirror or an untagged image.
// Only read its image ID. A fresh container gets its own ports and storage.
export function resolveImage(reference, lookup = inspect) {
  const { image, fallbackContainer } = typeof reference === "string" ? { image: reference } : reference;
  const id = lookup("image", image, "{{.Id}}");
  if (id || !fallbackContainer) return id;
  const source = lookup("container", fallbackContainer, "{{.Image}}");
  return source && lookup("image", source, "{{.Id}}");
}

// Discover optional local images before registering integration tests. Once
// setup starts, all Docker, readiness and assertion failures remain failures.
export function localImages(suite, ...references) {
  try { dockerCommand(); }
  catch {
    console.warn(`[${suite}] skipped: Docker is unavailable`);
    return null;
  }
  // Published 127.0.0.1 ports belong to the daemon host. Never send test
  // traffic to the same port on this machine when Docker is remote.
  const endpoint = process.env.DOCKER_HOST || docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  if (!endpoint.startsWith("unix:") && !/^(?:tcp|https?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(endpoint)) {
    console.warn(`[${suite}] skipped: a local Docker daemon is required for loopback publishing`);
    return null;
  }
  const images = [];
  for (const reference of references) {
    const id = resolveImage(reference);
    if (!id) {
      const reason = typeof reference === "string" ? reference :
        `${reference.image} or a usable image from ${reference.fallbackContainer}`;
      console.warn(`[${suite}] skipped: missing local image ${reason}`);
      return null;
    }
    images.push(id);
  }
  return images;
}

export function docker(...args) {
  const result = spawnSync([...dockerCommand(), ...args], { timeout: 30000 });
  if (result.exitCode !== 0) {
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  }
  return result.stdout.toString().trim();
}

export function publishedPort(id, port) {
  const bindings = JSON.parse(docker("inspect", "--format", "{{json .NetworkSettings.Ports}}", id));
  const binding = bindings[port]?.find(p => p.HostIp === "127.0.0.1");
  if (!binding?.HostPort) throw new Error(`Missing loopback mapping for ${port}`);
  return Number(binding.HostPort);
}

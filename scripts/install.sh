#!/usr/bin/env bash
# Install the aiot hook binary from GitHub Releases.
# Detects the platform, downloads the latest release binary, verifies the
# checksum, and installs to ~/.local/bin/aiot (no sudo required).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/yorch/ai-agents-observability/main/scripts/install.sh | bash
#
# Or to install a specific version:
#   curl -fsSL ... | bash -s -- --version v1.0.0
#
# Or to install to a custom directory:
#   curl -fsSL ... | bash -s -- --prefix /usr/local/bin

set -euo pipefail

REPO="yorch/ai-agents-observability"
VERSION=""
PREFIX=""
INSTALL_NAME="aiot"

# Parse args
while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "--version requires a value" >&2; exit 1; }
      [[ -z "$2" ]] && { echo "--version must not be empty" >&2; exit 1; }
      [[ "$2" == -* ]] && { echo "--version must not start with '-'" >&2; exit 1; }
      VERSION="$2"; shift 2 ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "--prefix requires a value" >&2; exit 1; }
      PREFIX="$2"; shift 2 ;;
    --help)
      echo "Usage: $0 [--version <tag>] [--prefix <dir>]"
      echo "  --version  Specific release tag (default: latest)"
      echo "  --prefix   Install directory (default: ~/.local/bin)"
      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

# Resolve default prefix: ~/.local/bin (user-writable, no sudo needed).
# Expand ~ explicitly — in a piped-to-bash context, tilde expansion does
# not always happen inside double quotes.
if [[ -z "${PREFIX}" ]]; then
  if [[ -z "${HOME}" || "${HOME}" == "/" ]]; then
    echo "HOME is not set — cannot determine default install prefix." >&2
    echo "Specify one with --prefix <dir>." >&2
    exit 1
  fi
  PREFIX="${HOME}/.local/bin"
fi

# Detect platform
OS="$(uname -s)"
ARCH="$(uname -m)"

case "${OS}-${ARCH}" in
  Darwin-arm64)   TARGET="darwin-arm64" ;;
  Darwin-x86_64)  TARGET="darwin-x64" ;;
  Linux-x86_64)   TARGET="linux-x64" ;;
  Linux-aarch64)  TARGET="linux-arm64" ;;
  *)
    echo "Unsupported platform: ${OS}-${ARCH}" >&2
    echo "Supported: darwin-arm64, darwin-x64, linux-x64, linux-arm64" >&2
    exit 1
    ;;
esac

echo "Detected platform: ${TARGET}"

# Determine version
if [[ -z "${VERSION}" ]]; then
  if ! VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name"' | head -1 | sed -E 's/.*"([^"]+)".*/\1/')"; then
    echo "Could not fetch latest release version from GitHub API." >&2
    exit 1
  fi
  if [[ -z "${VERSION}" ]]; then
    echo "Could not determine latest release version." >&2
    exit 1
  fi
fi

echo "Installing aiot ${VERSION} for ${TARGET}..."

# Create temp directory
TMPDIR="$(mktemp -d)"
trap 'rm -rf "${TMPDIR}"' EXIT

LAUNCHER="aiot-${TARGET}"
RUNTIME="aiot-runtime-${TARGET}"
LAUNCHER_URL="https://github.com/${REPO}/releases/download/${VERSION}/${LAUNCHER}"
RUNTIME_URL="https://github.com/${REPO}/releases/download/${VERSION}/${RUNTIME}"
CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${VERSION}/SHA256SUMS-hook"
CHECKSUMS_FILE="${TMPDIR}/SHA256SUMS-hook"

# Download both binaries. Prefer gh if it's installed AND authenticated (it
# respects API rate limits better), but fall back to plain curl — which is
# the realistic path for most users running curl|bash.
download_file() {
  local filename="$1" url="$2"
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh release download "${VERSION}" --repo "${REPO}" \
      --pattern "${filename}" \
      --dir "${TMPDIR}" 2>/dev/null || {
        rm -f "${TMPDIR}/${filename}"
        curl -fL --progress-bar "${url}" -o "${TMPDIR}/${filename}" || return 1
      }
  else
    curl -fL --progress-bar "${url}" -o "${TMPDIR}/${filename}" || return 1
  fi
}

echo "Downloading ${LAUNCHER} (launcher, ~300 KB)..."
download_file "${LAUNCHER}" "${LAUNCHER_URL}" || {
  echo "Failed to download ${LAUNCHER} from release ${VERSION}" >&2
  exit 1
}

echo "Downloading ${RUNTIME} (runtime, ~50–80 MB)..."
download_file "${RUNTIME}" "${RUNTIME_URL}" || {
  echo "Failed to download ${RUNTIME} from release ${VERSION}" >&2
  exit 1
}

# Fetch checksums via gh (if used) or separately via curl.
if [[ ! -f "${CHECKSUMS_FILE}" ]]; then
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh release download "${VERSION}" --repo "${REPO}" \
      --pattern "SHA256SUMS-hook" \
      --dir "${TMPDIR}" 2>/dev/null || true
  fi
fi

# Fetch checksums separately so the reason for a failure can be named. Every one of
# them stops the install, a 404 included: each release publishes this file, so a gap
# means a release that is incomplete or has been tampered with.
refuse_unverified() {
  echo "$1" >&2
  echo "Refusing to install an unverified binary." >&2
  echo "  Try again, or pick another release with --version <tag>: https://github.com/${REPO}/releases" >&2
  exit 1
}

if [[ ! -f "${CHECKSUMS_FILE}" ]]; then
  HTTP_CODE="$(curl -sL -o "${CHECKSUMS_FILE}" -w "%{http_code}" "${CHECKSUMS_URL}" 2>/dev/null || true)"
  case "${HTTP_CODE}" in
    200) ;;
    404) refuse_unverified "Release ${VERSION} has no SHA256SUMS-hook file." ;;
    000|"") refuse_unverified "Network failure fetching SHA256SUMS-hook." ;;
    *) refuse_unverified "Failed to fetch SHA256SUMS-hook (HTTP ${HTTP_CODE})." ;;
  esac
fi

# Verify checksums for both binaries (portable: sha256sum on Linux, shasum on macOS)
echo "Verifying checksums..."
# Strip CRLF in case the checksums file was generated on Windows.
CHECKSUMS_NORMALIZED="${TMPDIR}/SHA256SUMS-hook.unix"
tr -d '\r' < "${CHECKSUMS_FILE}" > "${CHECKSUMS_NORMALIZED}"

verify_one() {
  local filename="$1" expected_hash
  # The name with or without the leading * of binary mode.
  expected_hash="$(awk -v name="${filename}" '$2 == name || $2 == "*" name { print $1; exit }' "${CHECKSUMS_NORMALIZED}")"
  if [[ -z "${expected_hash}" ]]; then
    refuse_unverified "SHA256SUMS-hook of ${VERSION} has no entry for ${filename}."
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    echo "${expected_hash}  ${TMPDIR}/${filename}" | sha256sum -c - || return 1
  elif command -v shasum >/dev/null 2>&1; then
    (cd "${TMPDIR}" && echo "${expected_hash}  ${filename}" | shasum -a 256 -c -) || return 1
  else
    echo "Neither sha256sum nor shasum is installed — cannot verify checksum." >&2
    return 2
  fi
}

verify_one "${LAUNCHER}" || exit 1
verify_one "${RUNTIME}" || exit 1
echo "Checksums OK."

# Make both executable
chmod +x "${TMPDIR}/${LAUNCHER}" "${TMPDIR}/${RUNTIME}"

# Install both binaries to the prefix
if [[ ! -d "${PREFIX}" ]]; then
  echo "Creating ${PREFIX}..."
  mkdir -p "${PREFIX}"
fi
LAUNCHER_PATH="${PREFIX}/${INSTALL_NAME}"
RUNTIME_PATH="${PREFIX}/${INSTALL_NAME}-runtime"

# Warn about stale installs in the old default location.
OLD_DEFAULT="/usr/local/bin/${INSTALL_NAME}"
if [[ "${PREFIX}" != "/usr/local/bin" && -x "${OLD_DEFAULT}" ]]; then
  echo "WARNING: An existing aiot install was found at ${OLD_DEFAULT}." >&2
  echo "  The new default is ~/.local/bin. The old binary will remain at ${OLD_DEFAULT}" >&2
  echo "  until you remove it: sudo rm ${OLD_DEFAULT} /usr/local/bin/${INSTALL_NAME}-runtime" >&2
  echo "  Or pass --prefix /usr/local/bin to keep the old location." >&2
  echo "" >&2
fi

# Detect an existing install so we can report this as an upgrade rather
# than a silent overwrite. We deliberately do NOT execute the existing
# binary: the install prefix is user-writable (~/.local/bin by default), so
# a symlink or swapped binary there is a TOCTOU/symlink risk. Reporting the
# old version is not worth executing an untrusted path.
if [[ -L "${LAUNCHER_PATH}" ]]; then
  echo "Note: existing install at ${LAUNCHER_PATH} is a symlink — it will be overwritten."
elif [[ -f "${LAUNCHER_PATH}" ]]; then
  echo "Existing install detected at ${LAUNCHER_PATH}. It will be overwritten."
fi

SUDO=""
if [[ ! -w "${PREFIX}" ]]; then
  echo "Installing to ${PREFIX} requires sudo (it is not user-writable)..."
  echo "  To avoid sudo, re-run with --prefix ~/.local/bin" >&2
  SUDO="sudo"
fi

# Copy beside the destination, then rename over it. The temp directory is often on
# another filesystem, where mv is a slow copy onto the live path: an agent hook firing
# meanwhile would find a truncated binary.
install_file() {
  local src="$1" dest="$2" staged="$2.new.$$"
  if ! { ${SUDO} cp "${src}" "${staged}" && ${SUDO} chmod 755 "${staged}" && ${SUDO} mv -f "${staged}" "${dest}"; }; then
    ${SUDO} rm -f "${staged}"
    echo "Failed to install ${dest}" >&2
    exit 1
  fi
}

# Runtime first: a launcher without its runtime cannot start anything.
install_file "${TMPDIR}/${RUNTIME}" "${RUNTIME_PATH}"
install_file "${TMPDIR}/${LAUNCHER}" "${LAUNCHER_PATH}"

echo ""
echo "Installed: ${LAUNCHER_PATH} (launcher)"
echo "          ${RUNTIME_PATH} (runtime)"
echo ""

# Check if the install prefix is on the user's PATH. Canonicalize both
# sides with realpath so symlinks and trailing slashes don't cause a false
# negative (e.g. PREFIX=~/.local/bin vs PATH entry ~/.local/bin/).
canonicalize() {
  if command -v realpath >/dev/null 2>&1; then
    realpath -q "$1" 2>/dev/null || echo "${1%/}"
  else
    echo "${1%/}"
  fi
}
on_path=false
PREFIX_CANON="$(canonicalize "${PREFIX}")"
IFS=':' read -ra _path_dirs <<< "${PATH:-}"
for _dir in "${_path_dirs[@]}"; do
  if [[ "$(canonicalize "${_dir}")" == "${PREFIX_CANON}" ]]; then
    on_path=true
    break
  fi
done

if [[ "${on_path}" == "false" ]]; then
  echo "WARNING: ${PREFIX} is not on your PATH."
  echo "  Add it to your shell profile, then restart your terminal:"
  echo ""
  # Print shell-specific instructions based on $SHELL.
  case "${SHELL:-}" in
    */zsh)
      echo "  echo 'export PATH=\"${PREFIX}:\$PATH\"' >> ~/.zshrc" ;;
    */fish)
      echo "  fish_add_path ${PREFIX}" ;;
    */bash)
      echo "  echo 'export PATH=\"${PREFIX}:\$PATH\"' >> ~/.bashrc" ;;
    *)
      echo "  echo 'export PATH=\"${PREFIX}:\$PATH\"' >> ~/.bashrc  # or ~/.zshrc, ~/.config/fish/config.fish" ;;
  esac
  echo ""
fi

echo "Next steps:"
echo "  aiot config set web-url https://observability.example.com   # skip for a local server (default: localhost)"
echo "  aiot config set ingest-url https://ingest.example.com       # then check with: aiot config show"
echo "  aiot login      # authenticate via GitHub OAuth"
echo "  aiot install    # wire hooks into detected agents + start two background services (resident mode)"
echo "                  # or: aiot install --mode on-demand   (no background service; a short-lived drainer ships data)"
echo "  aiot status     # check health"
echo ""

# Mac quarantine warning — check both binaries
if [[ "${OS}" == "Darwin" ]]; then
  for f in "${LAUNCHER_PATH}" "${RUNTIME_PATH}"; do
    if xattr "${f}" 2>/dev/null | grep -q "com.apple.quarantine"; then
      echo "Note: macOS quarantine attribute detected on ${f}. If the binary is unsigned, run:"
      echo "  xattr -d com.apple.quarantine \"${f}\""
      echo ""
    fi
  done
fi

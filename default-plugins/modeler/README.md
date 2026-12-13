# c8ctl-plugin-modeler

Default c8ctl plugin that manages Camunda Desktop Modeler.

## Commands

- `c8ctl modeler install` — install the latest stable Desktop Modeler on
  macOS (Homebrew or the Camunda-signed release into `/Applications`),
  Windows (winget), or Linux (x64, into `/usr/bin` via sudo). Skips the
  installation when Modeler is already installed, and warns when a newer
  release is available.
- `c8ctl modeler update` — update through Homebrew, winget, or the direct
  release installation method. Reports when the installation is already up to
  date.
- `c8ctl modeler uninstall` — uninstall through the matching package manager or
  remove the direct app/release installation (`modeler remove` remains a
  compatibility alias). Linux file-type registrations
  are removed with Modeler's bundled XDG unregister script. Unmanaged
  installations are left untouched: direct macOS bundles in `/Applications` or
  `~/Applications` must be signed by Camunda, Windows installs must be managed by
  winget, and Linux installs must use c8ctl's versioned `/usr/bin` link.

Supports the global `--dry-run`, `--json`, `--quiet`, and `--verbose` flags.

### Downloads and package managers

Direct release downloads retry network failures and resume an interrupted
archive across runs when its saved ETag or Last-Modified validator still
matches. If it cannot be resumed safely, c8ctl explains why and starts again.
Incomplete archives stay in c8ctl's data directory; completed archives are
removed after extraction. A very slow download emits one warning with an
estimated completion time and network, proxy, mirror, and manual-download
guidance.

Set `C8CTL_MODELER_DOWNLOAD_URL` to a mirror base URL that uses the same
versioned path layout as the official release server. Homebrew and winget
commands, including their availability and installation probes, have a
15-minute timeout. Set `C8CTL_MODELER_PACKAGE_MANAGER_TIMEOUT_MS` to override
that timeout.

Package managers verify their packages. The macOS release publishes SHA-512
values in `latest-mac.yml`, but c8ctl retains its existing Camunda code-signature
verification after extraction rather than add a macOS-only checksum check. The
direct Linux archive has no checksum manifest.

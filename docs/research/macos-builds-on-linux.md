# Building, signing and testing macOS apps on Linux

Researched 2026-12-21. The question: can the macOS (and iOS) releases and PR checks of Eli's public repos run on GitHub's free Linux runners (`ubuntu-24.04`, `ubuntu-24.04-arm`), now that GitHub's macOS arm64 runners often never start? This note covers the current tools and projects for each step (compile, package, sign, notarize, upload, test), what each repo would need, what still needs a Mac, Apple's license terms, and a recommendation.

## In brief

- **Signing, notarizing, stapling and uploading work on Linux today, and Apple supports it.** `rcodesign` signs Mach-O files, `.app` bundles and DMGs, and Mozilla notarizes Firefox with it from Linux. Apple documents a Notary REST API "to avoid a macOS dependency". Its App Store Connect Build Upload API accepts uploads "using any language or platform". Transporter has an official Linux build.
- **Compiling works on Linux for C, Objective-C, Rust, Go and Bun.** It needs the macOS SDK for anything that links Apple frameworks, and `xmac` downloads that SDK from Apple's public software-update CDN with no Apple ID. Firefox, Bitcoin Core and, since May 2026, Bun build their macOS releases this way. I built an AppKit/CoreText binary on Linux with it, and it ran and verified on Eli's Mac ([Experiments](#experiments-run-for-this-note)).
- **Swift for macOS on Linux works, but only with beta tooling.** A plain swift.org toolchain pointed at the SDK fails (I tried). `xtool` 2.0 (beta, December 2026) builds SwiftPM packages and Xcode projects for `arm64-apple-macosx` on Linux, using an SDK it extracts from `Xcode.xip`. It can't sign Mac apps yet; `rcodesign` covers that. `omarchy-apple-dev` has a working SwiftPM → signed, notarized Mac app script built on the same parts.
- **Running macOS code still needs a Mac.** That covers unit tests that link AppKit/CoreML, end-to-end UI tests, and launching the packaged app as a smoke test. Darling can't do it: it is x86-64 only and its AppKit is a Cocotron reimplementation. `x86Sim` runs Apple's iOS simulator on Linux, but only iOS, tvOS, watchOS and visionOS, not macOS.
- **Apple's license is the open decision.** The Xcode and Apple SDKs Agreement allows the SDKs only on "Apple-branded computers" (§2.2.A) and forbids running "any part of the Apple Software on non-Apple-branded hardware" (§2.5, §2.7). Downloading through `xmac` avoids redistribution but not that clause. Horde's `docs/release.md` turned down cross-compiling for exactly this reason. Signing and notarizing on Linux don't touch the SDK and are not in question.
- **Recommendation:** start with the steps that carry no license question. Move the Bun CLIs off macOS runners entirely. Make the macOS test jobs advisory instead of merge-blocking. Then Eli decides whether to build against Apple's SDK on Linux. If yes, Horde moves first (Rust: the clearest path), and AeroSpace and MacParakeet get a time-boxed spike on `xtool`. Details in [Recommendation](#recommendation).

## The problem

Since early November 2026, GitHub-hosted macOS arm64 jobs sometimes never get a machine. After about 15 minutes they are cancelled with "The job was not acquired by Runner of type hosted even after multiple attempts" and "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times."

- AeroSpace v1.1.2's release ran into it today: run [50823729834](https://github.com/eli0shin/AeroSpace/actions/runs/50823729834), job `artifacts / macos`, 0 steps, cancelled after 15m01s with both annotations.
- GitHub support in [actions/runner-images#15291](https://github.com/actions/runner-images/issues/15291) (2026-11-20): "This is a capacity issue with the macOS hosted runners, not a problem with the images. We've seen it on arm64 `macos-15` and `macos-26`, and occasionally on `macos-15-intel` too… re-running doesn't reliably help… We don't have an ETA yet." Users were still reporting it on 2026-12-18.
- GitHub's docs team moved the matching docs request ([github/docs#46930](https://github.com/github/docs/issues/46930)) to an internal issue. `timeout-minutes` doesn't apply while a job waits for a runner.
- Horde and MacParakeet already put all their macOS work into one job per run and re-run unacquired jobs automatically (`horde/docs/ci.md`, `macparakeet/.github/workflows/rerun-unacquired.yml`). That reduces the damage, but they still wait.

Paid hosted macOS runners don't solve this for these repos either. WarpBuild ([FAQ](https://www.warpbuild.com/faq)), Depot ([docs](https://depot.dev/docs/github-actions/overview)) and Blacksmith ([quickstart](https://docs.blacksmith.sh/introduction/quickstart)) only serve repositories owned by GitHub organizations, and these repos belong to the personal account `eli0shin`. Namespace installs on personal accounts ([docs](https://namespace.so/docs/solutions/github-actions)). Cirrus Runners stopped taking new customers when Cirrus Labs joined OpenAI on 2026-04-07 ([announcement](https://cirruslabs.org/)). Depot also notes that "due to licensing constraints from Apple, our macOS runner capacity is not fully elastic" ([runner types](https://depot.dev/docs/github-actions/runner-types)). The cause is Apple's 24-hour minimum lease ([macOS 27 license](https://www.apple.com/legal/sla/docs/macOS27.pdf) §3.A(ii)), so every hosted Mac pool queues at peak times.

## The repos in scope

These are the public `eli0shin` repos that build and release macOS software. The list leaves out clones of upstream projects and forks made only for upstream contributions.

| Repo | What it ships | Language / build | macOS runner use today |
| --- | --- | --- | --- |
| [horde](https://github.com/eli0shin/horde) | `Horde.app` in a notarized DMG; iOS/iPadOS app to TestFlight | Rust (objc2: AppKit, Metal, QuartzCore, CoreText), libghostty-vt `.xcframework` (prebuilt), `cargo` | CI `macos` job on `xcode-27` (`just test-build`, `just test`, `just ios-check`, `just e2e`); release `macos` job builds, signs and notarizes the DMG, and builds, exports and uploads the TestFlight build |
| [AeroSpace](https://github.com/eli0shin/AeroSpace) (fork, own releases) | `AeroSpace.app` + `aerospace` CLI in a notarized DMG | Swift 6.4 (SwiftPM + XcodeGen `.xcodeproj`, a macro target, a C target exposing a private AX API), `Assets.xcassets`, `xcodebuild` | CI `test` job on `macos-latest` (`./test.sh`); release `macos` job |
| [macparakeet](https://github.com/eli0shin/macparakeet) (fork, own releases) | `MacParakeet.app` in a notarized DMG, plus the CLI | Swift 6 SwiftPM package built with `xcodebuild` (for package resource bundles); FluidAudio (CoreML), WhisperKit, GRDB; bundles Node, yt-dlp and C helper assets | CI build and tests on `xcode-27`; signed test DMG; release on `xcode-27` |
| [gh-proxy](https://github.com/eli0shin/gh-proxy) | `ghp` single-file binaries | Bun `--compile` | CI and release build each darwin binary on `macos-15` / `macos-15-intel`, check `codesign --verify` and run `--version` |
| [code-review-tui](https://github.com/eli0shin/code-review-tui) | `review` single-file binaries | Bun `--compile` | Release already cross-builds darwin on `ubuntu-latest`; CI still starts each binary on `macos-15` / `macos-15-intel` |
| [repos](https://github.com/eli0shin/repos), [tickets](https://github.com/eli0shin/tickets) | Bun single-file binaries | Bun `--compile` | None: darwin binaries are already built on `ubuntu-latest` |
| [artifacts](https://github.com/eli0shin/artifacts) | `artifact` CLI | Go, `CGO_ENABLED=0 GOOS=darwin` | None: built on `ubuntu-latest` |
| [openwhispr](https://github.com/eli0shin/openwhispr) (fork, own `-eli` releases, idle since 2026-10-02) | Electron app | electron-builder 26, plus Swift helper binaries built with `swiftc` | `macos-latest` builds, signs and notarizes |

## State of the art, step by step

### 1. Compiling against the macOS SDK

Anything that links an Apple framework (AppKit, Metal, CoreText, CoreML…) needs Apple's macOS SDK: headers, `.tbd` link stubs and Swift module interfaces. The open-source LLVM toolchain does the rest: `clang --target=arm64-apple-macos…`, `ld64.lld`, `llvm-lipo`.

**Getting the SDK.**

- **`Xcode.xip`**, extracted on Linux. Bitcoin Core documents extracting it with its [apple-sdk-tools](https://github.com/bitcoin/bitcoin/blob/master/contrib/macdeploy/README.md) and building "macOS Applications … on Linux using a recent LLVM". Downloading the xip needs an Apple ID, so CI can't fetch it unattended. It is the only source of the iOS SDK and of Xcode's own Swift toolchain resources.
- **[xmac](https://github.com/jarred-sumner/xmac)** (Apache-2.0/MIT, created 2026-05-25 by Jarred Sumner) "downloads and extracts macOS SDKs straight from Apple's public CDN — no Apple ID, no Mac, no Xcode, and nothing redistributed". It fetches only the ~55 MiB SDK sub-package of the Command Line Tools from `swcdn.apple.com` and asks you to accept Apple's license (`--accept-license`). Bun's CI uses it ([`scripts/build/xmac.mjs`](https://github.com/oven-sh/bun/blob/main/scripts/build/xmac.mjs)). Limits: it has the macOS SDK only (no iOS), and the commit Bun vendors reads a software-update catalog that lists macOS 26 and earlier. Whether it sees the Command Line Tools for macOS 27 is unverified; on 2026-12-21 it served MacOSX26.5.
- **[osxcross](https://github.com/tpoechtrager/osxcross)** (active, last push 2026-12-16) packages an SDK taken out of Xcode and wraps clang and the cctools.

**Who builds macOS releases on Linux in production.**

- **Firefox.** Mozilla's taskcluster cross-compiles macOS builds on Linux with clang, `ld64.lld` and a fetched `MacOSX*.sdk` ([`macos-setup.sh`](https://raw.githubusercontent.com/mozilla-firefox/firefox/main/taskcluster/scripts/misc/macos-setup.sh)). It then notarizes "on signingscript (linux) using rcodesign" ([task kinds](https://firefox-source-docs.mozilla.org/taskcluster/kinds.html)).
- **Bitcoin Core** builds deterministic macOS releases on Linux with an SDK extracted from Xcode 26.1.1 ([macdeploy README](https://github.com/bitcoin/bitcoin/blob/master/contrib/macdeploy/README.md)).
- **Bun** has shipped release binaries cross-compiled on Linux since [oven-sh/bun#31303](https://github.com/oven-sh/bun/pull/31303) (merged 2026-05-25): "the macOS binaries that ship from the release step are cross-compiled — the mac fleet only runs tests." It replaces Apple's linker-time ad-hoc signing with its own post-link tool and applies the Developer ID in a separate release step.

**Rust.** The `aarch64-apple-darwin` target works from Linux with the SDK: either clang + `ld64.lld` as the linker (`-C linker=clang -C link-arg=-fuse-ld=lld -C link-arg=--target=…`, as Firefox's `MACOS_RUSTFLAGS` does), or [cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild) with `SDKROOT` set. cargo-zigbuild is active (v0.25.1, 2026-12-19), and its Docker image ships a macOS SDK. Horde's `docs/release.md` points out that "Zig ships no framework stubs", so either path needs the SDK.

**Go.** With `CGO_ENABLED=0`, `GOOS=darwin` needs no SDK, and the Go linker ad-hoc signs arm64 output. `artifacts` already releases this way.

**Bun.** `bun build --compile --target=bun-darwin-arm64` downloads Bun's own darwin runtime and needs no SDK ([docs](https://bun.com/docs/compiler/executables)). Bun 1.3.12 wrote a truncated signature ([oven-sh/bun#29120](https://github.com/oven-sh/bun/issues/29120)), fixed in 1.3.13. The comment in `gh-proxy/.github/workflows/version.yml` ("a darwin-arm64 binary cross-compiled on Linux fails macOS signature checks") is stale: a Bun 1.4.5 cross-build from Linux passed `codesign --verify --strict` and ran ([Experiments](#experiments-run-for-this-note)).

**Swift.** This is where most of the 2026 work is:

- **[xtool](https://github.com/xtool-org/xtool)** (19k stars, by Kabir Oberai) is a "cross-platform Xcode replacement". 1.x builds SwiftPM packages into iOS apps on Linux and signs and installs them. [2.0.0-beta](https://github.com/xtool-org/xtool/pull/449) (beta.1 2026-11-16, beta.5 2026-12-21) drives Apple's open-source [Swift Build](https://github.com/swiftlang/swift-build) directly. It can build `.xcodeproj` / `.xcworkspace` and "build macOS apps with `xtool dev build --triple arm64-apple-macosx`", with "no support for signing Mac apps yet". beta.5 added an emulated `actool` (asset catalogs) and `xcstringstool`. It needs a swift.org Swift 6.4 toolchain on Linux and an `Xcode.xip` (Xcode 27.1 in its [Linux install guide](https://github.com/xtool-org/xtool/blob/main/Documentation/xtool.docc/Installation-Linux.md)). From that it builds a Darwin Swift SDK covering `arm64-apple-macosx`, `arm64-apple-ios` and the simulator, linked with `ld64.lld` ([SDKBuilder.swift](https://github.com/xtool-org/xtool/blob/main/Sources/XToolSupport/SDKBuilder.swift)). The 2.0 PR's own automated review lists open defects ("signing can leave executables non-executable… failed Swift Build runs can report success").
- **[omarchy-apple-dev](https://github.com/joshuaswarren/omarchy-apple-dev)** (MIT, 2k stars, created 2026-09-09) builds on xtool. It adds Linux `actool`/`ibtool` stand-ins and an `xcodebuild` stand-in over Swift Build with [sweetpad](https://github.com/sweetpad-dev/sweetpad)'s Linux front end ([swiftbuild/README.md](https://github.com/joshuaswarren/omarchy-apple-dev/blob/main/swiftbuild/README.md)). Its `ship-mac.sh` takes a SwiftPM package to an arm64 `.app`, signs it with a Developer ID through `rcodesign`, and notarizes it ([GETTING-STARTED.md §5](https://github.com/joshuaswarren/omarchy-apple-dev/blob/main/GETTING-STARTED.md)). For iOS it reports Linux-built NetNewsWire, IceCubes and Mastodon uploads as `VALID` in App Store Connect.
- **[xcross](https://xcross.sh/docs/darwin-sdk/)** turns an `Xcode.xip` into a Darwin Swift SDK. It notes that "Xcode 27 SDKs need Swift 6.4+ on Linux" and that it patches clang's builtin headers. Its own warning: "Sections 2.5 and 2.7 of the Xcode and Apple SDKs Agreement prohibit installing or using the iOS SDK on non-Apple-branded hardware."
- **[Runway](https://github.com/vinitjogani/runway)** (alpha, created 2026-11-24, no license yet) goes the other way: it reimplements SwiftUI/AppKit over GTK so Mac apps run on Linux. That is useful for previews, not for producing or testing a real Mac build.

A swift.org Swift 6.4.4 toolchain plus the xmac SDK does not work as is. The SDK's `Swift.swiftinterface` needs `SwiftShims` from Xcode's toolchain resources, and clang then chokes on the SDK's headers ([Experiments](#experiments-run-for-this-note)). Swift needs a prepared Darwin Swift SDK, which today means xtool/xcross plus `Xcode.xip`.

**Tauri and Electron.** Tauri builds macOS bundles on macOS only ([tauri-docs#3097](https://github.com/tauri-apps/tauri-docs/issues/3097)). A community PR for Linux → macOS DMG bundling (cross + rcodesign + genisoimage + libdmg-hfsplus) was closed unreviewed ([tauri#16340](https://github.com/tauri-apps/tauri/issues/16340)). electron-builder says "macOS Code Signing works only on macOS. Cannot be fixed" ([Multi Platform Build](https://www.electron.build/docs/features/multi-platform-build/)), and v27's `forceCodeSigning` fails any macOS build on a non-macOS host ([v27 changes](https://www.electron.build/docs/migration/v27-build-changes/)). For openwhispr, a Linux path would mean assembling the `.app` outside electron-builder.

### 2. Resources: asset catalogs, icons, Metal, CoreML

- **`actool`** (asset catalogs and Icon Composer `.icon` → `Assets.car`) ships only with Xcode. xtool 2.0-beta.5 has an "emulated actool", and omarchy-apple-dev has its own `actool` in `tools/darwin-tools`. Horde avoids the problem by committing the compiled `assets/icon/Assets.car` and `.icns` (`scripts/make-icon` needs macOS). AeroSpace compiles `resources/Assets.xcassets` at build time.
- **Metal** shaders: xtool 2.0-beta.2 "adds support for Metal compilation". Only MacParakeet's opt-in MLX build uses Metal, and CI doesn't build it.
- **CoreML**: FluidAudio downloads compiled models at run time, so nothing is compiled at build time.

### 3. Packaging

An `.app` is a directory, so any OS can assemble it. For the DMG:

- **[mozilla/libdmg-hfsplus](https://github.com/mozilla/libdmg-hfsplus)** (GPL-3.0, last push 2026-12-07) converts an image built with `genisoimage -apple` / `xorriso` into a compressed UDIF DMG. Firefox and the Tauri PR above use it.
- Linux has no `hdiutil verify` or `attach`. Today the release scripts mount the DMG and check the app inside; on Linux that check has to read the image some other way. Not verified.
- A notarized `.zip` is the simpler alternative. Bitcoin Core's macOS deploy step produces `Bitcoin-Core.zip`. Horde's `docs/release.md` chose a DMG because a DMG can carry a stapled ticket, and a zip can't.

### 4. Signing

- **[rcodesign / apple-codesign](https://gregoryszorc.com/docs/apple-codesign/stable/)** (Gregory Szorc, MPL-2.0) signs Mach-O files, bundles, `.pkg` and `.dmg` files, with hardened runtime and entitlements, from a `.p12` or PEM files. The same tool notarizes and staples. Mozilla uses it in production. Maintenance is light: the last release is 0.29.0 (2024-11-29), and `apple-codesign` commits in 2026 are dependency updates (latest 2026-08-09). Pin a version and keep a Mac fallback for when Apple changes the signature format.
- **[quill](https://github.com/anchore/quill)** (Anchore, Apache-2.0, active) signs and notarizes single Mach-O binaries only.
- **Bun** and **Go** ad-hoc sign arm64 output themselves. A Developer ID signature for the CLIs would be a later `rcodesign sign`.

### 5. Notarizing and stapling

Apple documents the [Notary API](https://developer.apple.com/documentation/notaryapi) for the case where "you need to avoid a macOS dependency when uploading your app to the notary service". It authenticates with an App Store Connect API key (JWT) ([submitting over the web](https://developer.apple.com/documentation/notaryapi/submitting-software-for-notarization-over-the-web)). `rcodesign notary-submit --staple` wraps it and staples the result ([docs](https://gregoryszorc.com/docs/apple-codesign/stable/apple_codesign_rcodesign_notarizing.html)).

One consequence for the current secrets: the release scripts sign in to `notarytool` with an Apple ID and app-specific password (`NOTARY_APPLE_ID`, `NOTARY_APP_SPECIFIC_PASSWORD`), and the Notary API takes an App Store Connect API key instead. Horde already holds one for TestFlight (`APP_STORE_CONNECT_API_KEY_*`).

### 6. iOS: TestFlight from Linux

- The **App Store Connect Build Upload API** (`POST /v1/buildUploads`, API 4.1, introduced at [WWDC25](https://developer.apple.com/videos/play/wwdc2025/324/)) lets you "upload your build using any language or platform you prefer" ([reference](https://developer.apple.com/documentation/appstoreconnectapi/build-uploads)).
- **Transporter** officially runs on Linux. For app uploads on Linux and Windows it requires `-assetDescription AppStoreInfo.plist`, a file "exported from Xcode" ([Transporter guide](https://help.apple.com/itc/transporteruserguide/en.lproj/static.html)).
- The IPA itself: build with the iOS SDK (only in `Xcode.xip`), embed the App Store provisioning profile, and sign with `rcodesign`. omarchy-apple-dev's `ship.sh` does all of this and reports `VALID` builds.

### 7. Testing

| Approach | What it runs | Useful here? |
| --- | --- | --- |
| Compile-only checks for the darwin target on Linux (`cargo clippy --target aarch64-apple-darwin`, Swift build for `arm64-apple-macosx`) | Nothing runs; type-checks, warnings-as-errors and linking against the real SDK | Yes, as the required PR gate (needs the SDK) |
| Tests of platform-neutral code on Linux | Code that doesn't import Apple frameworks | Horde already does this (`check` job, `e2e (linux)`). Little of the Swift apps qualifies: 98 AeroSpace source files import AppKit, Cocoa or ApplicationServices (90 of them in `AppBundle`), and 53 MacParakeet test files import AppKit, SwiftUI, AVFoundation, CoreML or CoreAudio |
| [x86Sim](https://github.com/x86sim/x86sim) (GPL-3.0, created 2026-10-28, v0.18.0 on 2026-12-19) | Apple's unmodified iOS/iPadOS/tvOS/watchOS/visionOS 27 simulator runtimes on x86-64 Linux, through Darling + dynarmic + Metal-on-Vulkan; XCTest/XCUITest with JUnit output; a GitHub Action for `ubuntu-24.04` ([CI.md](https://github.com/x86sim/x86sim/blob/main/docs/CI.md)) | Only for Horde's iOS app, later. It doesn't run macOS apps. It also runs Apple Software on non-Apple hardware |
| [Darling](https://github.com/darlinghq/darling) (latest release 2026-06-09) | x86-64 macOS binaries on Linux; AppKit is a Cocotron reimplementation; "GUI application support is in active development" | No: Eli's apps are arm64, and tests would run against a reimplemented AppKit |
| macOS VMs on Linux (OSX-KVM and similar) | x86 macOS guests only | No: macOS 27 doesn't run on Intel ("macOS Tahoe will be the final release for Intel Macs", [Platforms State of the Union, WWDC25](https://www.theregister.com/software/2025/06/10/apple-says-macos-26-will-be-the-last-to-support-intel-chips/971704)), and the macOS license allows virtualization only on Apple hardware (§2.B(iii)) |

**So anything that executes macOS code needs Apple hardware running macOS.** That covers the Swift test suites, `cargo test` of Horde's objc2 code, Horde's and AeroSpace's end-to-end tests, and launching the packaged app from the mounted DMG.

## Apple's license terms

**Xcode and Apple SDKs Agreement** ([PDF](https://www.apple.com/legal/sla/docs/xcode.pdf)). Apple Software covers the Xcode Developer Tools and the Apple SDKs, the macOS SDK included.

- Header: "USE OF APPLE SOFTWARE … IS AUTHORIZED ONLY FOR EXECUTION ON AN APPLE-BRANDED PRODUCT RUNNING MACOS."
- §2.2.A: install "on Apple-branded computers that are owned or controlled by You".
- §2.5: "You are expressly prohibited from separately using the Apple SDKs or attempting to run any part of the Apple Software on non-Apple-branded hardware."
- §2.7: "You agree not to, install, use or run the Apple Software or Apple Services on any non-Apple-branded computer or device… [or] upload to or host on any website or server… or redistribute".

**What this means for each approach:**

- **No Apple Software involved:** signing with `rcodesign` or `quill`, notarizing through the Notary API, uploading through the Build Upload API or Transporter for Linux, and building Go or Bun binaries. These are Apple services Apple documents for non-macOS use, or tools that use nothing of Apple's.
- **Apple's SDK on a GitHub Linux runner (Azure hardware):** compiling anything that links Apple frameworks. This runs into §2.2.A, §2.5 and §2.7, whether the SDK comes from `Xcode.xip` or from xmac. xmac avoids redistribution, not the hardware clause. Firefox, Bitcoin Core and Bun do it anyway; whether any of them has a separate arrangement with Apple is not public. xcross and x86Sim tell their users that compliance is theirs.
- **Caching the extracted SDK:** an SDK in a public repo's Actions cache or artifacts is reachable from workflows that fork PRs can trigger, which adds redistribution to the problem. Fetch it per run (xmac), or keep it in private storage that only the protected `signed-release` environment can read.

Horde's `docs/release.md` ("Where it builds") already turned down cross-compiling for this reason and kept releases on Apple hardware. Moving builds to Linux reverses that decision, and only Eli can make it. This note is not legal advice.

## What each repo would need

**Bun CLIs: gh-proxy, code-review-tui** (no license question).

- gh-proxy's release: build `bun-darwin-arm64` and `bun-darwin-x64` on `ubuntu-latest`, as code-review-tui, repos and tickets already do, and drop the stale comment.
- CI for both: replace the macOS `--version` smoke jobs with Linux checks of the darwin binaries. Check the Mach-O header and arch (`file`, `llvm-objdump --macho --private-headers`) and the signature (`rcodesign print-signature-info`, or `rcodesign verify`). Or drop those jobs. A test that executes the darwin binary needs a Mac.

**Horde: Rust and iOS.**

- **macOS app:** `cargo build --release --target aarch64-apple-darwin` on `ubuntu-24.04-arm` (or x64), using clang and `ld64.lld` from LLVM ≥ 19 and the xmac SDK. objc2 only needs the framework stubs to link. The libghostty-vt `.xcframework` is downloaded prebuilt. `ghostty-vt-sys/build.rs` chooses it by `CARGO_CFG_TARGET_OS`, not by host, so a macOS target built on Linux takes the xcframework. `Assets.car` and the `.icns` are committed.
- **Bundle and release:** assemble the bundle (`scripts/bundle-macos` is file copying and an Info.plist, with `lipo`/`vtool` checks that become `llvm-lipo`/`llvm-otool`), sign with `rcodesign sign --for-notarization` using the hardened runtime and `assets/macos/herdr-frontend.entitlements`, build the DMG with libdmg-hfsplus, then notarize and staple both the app and the DMG with `rcodesign notary-submit --staple`.
- **iOS:** `aarch64-apple-ios` needs the iOS SDK, so `Xcode.xip`, kept in private storage. Signing would follow omarchy's `ship.sh` recipe and the upload would go through the Build Upload API, replacing `xcodebuild -exportArchive`.
- **PR checks:** `cargo clippy --target aarch64-apple-darwin` (and `aarch64-apple-ios*` once the iOS SDK is available) plus the current Linux jobs. `just test` on macOS and the macOS e2e need a Mac.

**AeroSpace: Swift, Xcode project.**

- **Build:** either `xtool dev build --triple arm64-apple-macosx` on the generated `.xcodeproj` (2.0 beta; asset catalogs need beta.5's emulated `actool`), or a SwiftPM build of the `aerospace` and `AeroSpaceApp` products with the Darwin Swift SDK, then assembling the bundle the way `ship-mac.sh` does. Package.swift's comment on its SwiftPM app product says "Don't use this build for release, use xcode instead", so the SwiftPM route has to match what the Xcode build produces.
- **Toolchain:** Swift 6.4.x on Linux to match Xcode 27, which `.swift-version` (6.4.3) already pins, plus `Xcode.xip` for the Darwin SDK.
- **Private API:** `PrivateApi` links `_AXUIElementGetWindow` through the SDK's `.tbd`, which is the same file Xcode links against.
- **Signing:** rcodesign for both binaries and the DMG.
- **PR checks:** the compile for `arm64-apple-macosx` and `swiftlint` run on Linux. `swift-test.sh`, `script/test-install.sh`, the CLI `--help` checks and `periphery` run macOS code and need a Mac.

**MacParakeet: Swift package.**

- **Build:** a SwiftPM build of the package for `arm64-apple-macosx` with the Darwin Swift SDK. The release uses `xcodebuild` today because it produces the packages' resource bundles; SwiftPM's Swift Build backend (`--build-system swiftbuild`, which omarchy uses) produces them too, but this needs checking for WhisperKit's and FluidAudio's resources.
- **Bundle assets:** the C runtime probe (`xcrun clang …`) becomes `clang --target=arm64-apple-macos…`. The Node runtime and yt-dlp are downloads.
- **Signing and notarizing:** rcodesign, and the Notary API with an API key.
- **Tests:** the XCTest/Swift Testing suites import CoreML, AVFoundation, AppKit and SwiftUI, so they need a Mac.

**openwhispr: Electron, idle.** electron-builder won't sign macOS on Linux. A Linux path means building the Swift helpers with the Darwin Swift SDK, assembling and signing the `.app` outside electron-builder, then building the DMG and notarizing. Not worth doing until releases resume.

## What still needs a Mac

1. **Running macOS code:** unit tests that link Apple frameworks, end-to-end UI tests, the launch smoke test from the mounted DMG, and `hdiutil`-level verification of the image.
2. **Apple-only build tools that Linux replacements haven't caught up with:** `actool` for new Icon Composer icons (Horde regenerates `Assets.car` by hand on a Mac), storyboards, App Intents metadata. xtool and omarchy cover some of these, in beta.
3. **Anything Eli decides to keep on Apple hardware for license reasons:** every compile against Apple's SDKs.
4. **First notarization of a new pipeline, when Apple rejects it:** rcodesign's docs recommend proving that the app notarizes with Apple's tools first.

## Recommendation

**Step 1, now, with no license question and no new tools beyond `rcodesign`:**

1. **gh-proxy:** move the release's darwin builds to `ubuntu-latest` like code-review-tui, and replace both CLIs' macOS smoke jobs with Linux Mach-O and signature checks. After this, the Bun CLIs never wait for a Mac.
2. **Horde, AeroSpace, MacParakeet:** stop requiring the macOS test jobs for merges. The required checks become the Linux jobs. The macOS job still runs on every PR and on `main`, keeps its auto-rerun, and reports failures without blocking. PRs merge without a Mac, and macOS regressions still surface, later. The cost: a macOS-only regression can reach `main`, and a release built from that `main` would ship it.
3. **Releases that stay on macOS for now:** keep the one-job setup, and give AeroSpace the automatic re-run of unacquired jobs that Horde and MacParakeet already have (`rerun-unacquired.yml`). AeroSpace has none, which is why v1.1.2's release needs a manual re-run.

**Step 2, if Eli accepts building against Apple's SDK on Linux runners** (see [Apple's license terms](#apples-license-terms)):

1. **Horde first.** Port `scripts/release-macos` to Linux: cargo with the xmac SDK, bundle, rcodesign, libdmg-hfsplus, then notary-submit and staple. Switch the release's notarization secrets to an App Store Connect API key. The PR gate gains `cargo clippy --target aarch64-apple-darwin`. Keep the macOS release job as a manual fallback until a Linux-built DMG installs, passes Gatekeeper and runs on Eli's Mac. TestFlight follows separately: it needs `Xcode.xip` in private storage, plus the Build Upload API.
2. **A spike for AeroSpace, time-boxed:** build with `xtool` 2.0 beta (or SwiftPM + the Darwin Swift SDK) and sign with rcodesign. Success means a Linux-built, notarized DMG that runs on Eli's Mac. If it works, MacParakeet follows the same path. If xtool's beta defects block it, wait for xtool 2.0 stable; it moves weekly.
3. **Leave openwhispr** until it releases again.

**If Eli declines**, Linux takes over signing, notarizing, DMG building and uploading only if the build hands an unsigned `.app` from a macOS job to a Linux job. That doesn't reduce the macOS runner time a release needs, so it isn't worth doing for capacity reasons. Then the only way off GitHub's pool is Apple hardware someone else runs: Namespace is the only provider checked here that serves personal-account repos, billed per minute ([Namespace pricing](https://namespace.so/pricing)). It is paid, and its Mac pool has the same 24-hour-lease constraint.

## Experiments run for this note

All run on 2026-12-21 in Docker (Linux arm64, the same architecture as `ubuntu-24.04-arm`) on Eli's M1 Pro. Each output was checked natively on macOS. Nothing ran on x64 Linux.

1. **Bun cross-build.** `oven/bun:1.4.5`: `bun build --compile --target=bun-darwin-arm64`. On macOS: `codesign --verify --strict` → "valid on disk, satisfies its Designated Requirement" (`flags=0x20002(adhoc,linker-signed)`), and the binary ran.
2. **Objective-C + AppKit with the xmac SDK.** `debian:trixie`, clang 19.1.7, `xmac splat --accept-license --sdk-only` (MacOSX26.5.sdk, 32,350 files, ~730 MiB unpacked), then `clang --target=arm64-apple-macos13 -isysroot … -fuse-ld=lld -framework AppKit -framework CoreText`. On macOS: the signature verified (`adhoc,linker-signed`), `LC_BUILD_VERSION` showed minos 13.0 / sdk 26.5, and it ran: "AppKit 2775.200000, CoreText font Helvetica".
3. **rcodesign.** A copy of (2) re-signed on Linux with `rcodesign 0.29.0 sign --code-signature-flags runtime`. On macOS: `flags=0x10002(adhoc,runtime)`, verified, ran. This was an ad-hoc signature; a Developer ID signature and notarization were not tested, because they need the signing secrets.
4. **Swift with the xmac SDK.** `swift:6.4` (Swift 6.4.4), `swiftc -target arm64-apple-macos14 -sdk MacOSX.sdk -use-ld=lld` on a file importing AppKit and SwiftUI. It failed with "no such module 'SwiftShims'" and "this SDK is not supported by the compiler (the SDK is built with … 6.3.2 …)". Adding the Linux shims (`-I /usr/lib/swift/shims`) led to hundreds of SDK header errors. Swift needs a prepared Darwin Swift SDK (xtool, xcross).

Not tested: xtool (needs an `Xcode.xip` download with an Apple ID), Rust with objc2, DMG creation with libdmg-hfsplus, and notarization from Linux.

# Testing macOS and iOS apps on Linux

Researched 2026-12-21. This follows up [macos-builds-on-linux.md](macos-builds-on-linux.md), which found that building, signing, notarizing and uploading can move to GitHub's Linux runners and testing can't. Eli: "the only blocker here is testing, and we need to figure out how to test… I've seen people… run iPhone simulators on Linux." This note covers the current tools and active projects for running Apple-platform tests on Linux: unit tests that link Apple frameworks, UI and end-to-end tests, and the iOS simulator. It then says what Horde, AeroSpace and MacParakeet could run that way.

## In brief

- **iOS: yes, and this is new.** Since October 2026, several projects run Apple's own, unmodified iOS simulator runtimes on Linux, on Darling with a Metal-to-Vulkan layer. Two of them target CI:
  - **[x86Sim](https://github.com/x86sim/x86sim)** runs on x86-64 Linux and translates the simulator's arm64 code. It has the widest XCTest/XCUITest support and a GitHub Action, but by its own docs that action has never been run on GitHub's hosted runners.
  - **[Frostline](https://github.com/Crowd-Volt/frostline)** runs on arm64 Linux and runs the code natively. Its action was measured on GitHub's `ubuntu-24.04-arm` runners, about 7 to 10 minutes per job, but it is four days old, iPhone-only and iOS 26.5-only.

  Both produce JUnit results.
- **macOS: still no.** Nothing runs Apple-silicon macOS apps or their tests faithfully on GitHub's Linux runners.
  - Darling gained arm64 support in November 2026, but its AppKit is a reimplementation (Cocotron), not Apple's.
  - arm64 macOS VMs now boot on Linux: under KVM on bare-metal arm64 hosts, or emulated (TCG) on x86-64. GitHub's arm64 runners expose no KVM, and the emulated route is research code that takes about two minutes just to reach SSH.
  - The macOS license allows macOS VMs only on Apple hardware.
- **For Eli's apps:**
  - **Horde iOS** can gain the runtime tests it has never had: a launch and drive-through in a simulator on a Linux runner.
  - **Horde macOS** already tests most of its code on Linux. Its macOS-only layer still needs a Mac.
  - **AeroSpace and MacParakeet** have no Linux runtime path. Their test suites link AppKit, CoreML, AVFoundation and CoreAudio, so they stay on Apple hardware. Linux can only compile-check them.
- **Apple's license is the same open question as for builds.** x86Sim's README says it itself: "Apple's license allows its simulators only on Apple-branded computers."
- **Recommendation:** spike Horde's iOS app on both simulators on hosted runners, using a simulator build made on the Mac. Make whichever passes an advisory iOS job. For macOS runtime tests, keep the macOS jobs but make them advisory, as the builds note recommends. If their signal comes too late, run them on Apple hardware outside GitHub's pool (see [Running the macOS tests off GitHub's pool](#running-the-macos-tests-off-githubs-pool)). Details in [Recommendation](#recommendation).

## What each repo tests today

| Repo | Tests | Runs on Linux today | Needs a macOS runtime |
| --- | --- | --- | --- |
| Horde | `just test` (fmt, clippy, `cargo test`), `just e2e` scenarios in a real window, `just ios-check` (clippy for `aarch64-apple-ios` and `-ios-sim`, then the simulator bundle) | `check` job: `just test`. `e2e (linux)`: the same scenarios on a headless sway (`docs/e2e.md`) | `just test` on macOS (24 files have `cfg(target_os = "macos")` code: the window, keys, CoreText fonts, logout), the macOS e2e. The iOS app's own logic modules (`crates/ios/src/{keys,files,network,settings}.rs`, `crates/app/src/ios/`, about 50 `#[test]`s) already compile and run on the host. Its UIKit host (`crates/ios/src/{app,host}`) is tested only by hand in the simulator (`docs/ios.md` "Testing") |
| AeroSpace | `./test.sh`: `swift test` (476 Swift Testing `@Test`s in 54 files of `Sources/AppBundleTests`), `aerospace -h/-v` checks, `script/test-install.sh`, lint, generate | `swiftlint` only | Everything else. Every test does `@testable import AppBundle`, and 90 `AppBundle` files import AppKit. The tests themselves are in-memory model tests (`setUpWorkspacesForTests`, test windows), not WindowServer tests, so they need AppKit to load but no screen |
| MacParakeet | `swift build --build-tests`, then `scripts/ci/run_tests.py` (XCTest + Swift Testing, 341 test files), CLI smoke, installer checks | `preflight`: Python CI-script tests, README references, `test_install.sh` | All the Swift tests. 278 test files `@testable import MacParakeetCore`, which imports AVFoundation (18 files), FluidAudio/CoreML (17), OSLog (43), AppKit (7) and CoreAudio (5) |

## iOS: Apple's simulator on Linux

### How they work

Apple's simulator runtime (about 8 GB, from the same public catalog Xcode reads, with no Apple ID) is a complete iOS userland built for macOS's kernel. The Linux projects run it on three layers ([x86Sim ARCHITECTURE.md](https://github.com/x86sim/x86sim/blob/main/docs/ARCHITECTURE.md), [Frostline README](https://github.com/Crowd-Volt/frostline#how-it-works)):

- **Darling** answers the XNU system calls and Mach IPC.
- **The CPU.** On x86-64, a translator runs the arm64 code: dynarmic, ahead of time where it can. On arm64 Linux, the code runs natively.
- **Graphics.** Metal is drawn through Vulkan (metal2vulkan, or Darling's Indium), on a GPU or on Mesa's lavapipe on the CPU.

The device services a Mac would provide (display, input, CoreSimulator's launchd handshake) are small stand-ins. Because the frameworks are Apple's own binaries, an app sees the same UIKit, SwiftUI, Foundation and CoreML as in Apple's simulator. That is what makes these useful for tests, unlike reimplementations.

### The projects

| Project | Host | Started | State (2026-12-21) | Tests and CI |
| --- | --- | --- | --- | --- |
| [x86Sim](https://github.com/x86sim/x86sim) | x86-64 Linux, glibc ≥ 2.39 | 2026-10-28 | v0.18.0 (2026-12-19), releases every few days; 771 stars; GPL-3.0-or-later; iOS/iPadOS/tvOS/watchOS/visionOS 27; iPhone and iPad | `x86sim test` runs XCTest, XCUITest and Swift Testing as `xcodebuild test-without-building` does, with JUnit, `results.json` and an Xcode-format `.xcresult` ([TESTING.md](https://github.com/x86sim/x86sim/blob/main/docs/TESTING.md)). It has a GitHub Action and a GitLab script ([CI.md](https://github.com/x86sim/x86sim/blob/main/docs/CI.md)) |
| [Frostline](https://github.com/Crowd-Volt/frostline) | arm64 Linux | 2026-12-17 | v0.2.0 (2026-12-20); 25 stars; GPL-3.0-only; alpha; iOS 26.5 only; iPhone 16/17 models, no iPad | XCTest and XCUITest bundles plus Maestro flows, with JUnit. Its GitHub Action for `ubuntu-24.04-arm` was measured on hosted runners ([ci.md](https://github.com/Crowd-Volt/frostline/blob/main/docs/ci.md)) |
| [xsim / xtoolbox](https://github.com/StackFlip/xsim) | x86-64 verified, arm64 "pending" | 2026-12-11 | Developer preview, 0 stars; iOS 26.5; `simctl` interface in a rootless container | `simctl`-style install, launch, screenshot and accessibility snapshot |
| [simyard](https://github.com/RealDoc06/simyard) | x86-64 | 2026-12-04 | Early; aimed at agents | Agent CLI/MCP; no test runner documented |
| [isim](https://github.com/kolabs-dev/isim) | x86-64 | 2026-10-05 | 85 stars | Its own reimplementation: "SwiftUI is isim's own implementation", x86-64 simulator binaries. A pass there doesn't show the app works on Apple's frameworks, so it isn't useful for these tests |
| agent-sim, Tomacco, simbox | — | Oct–Dec 2026 | Wrappers around x86Sim | — |
| [vphone-linux](https://github.com/YahiaAngelo/vphone-linux), [iosvm](https://github.com/lshan99q/iosvm) | x86-64 (QEMU TCG) | Oct 2026 | Full iOS VMs (Apple's PCC research platform); boot to the home screen in minutes; one test PC each | Not test tools. A cold app launch took 19–20 s |

The ecosystem is very young and moves fast. x86Sim is the one the others build on, and Darling has merged its fixes upstream.

### x86Sim in CI

What its docs say ([CI.md](https://github.com/x86sim/x86sim/blob/main/docs/CI.md), [TESTING.md](https://github.com/x86sim/x86sim/blob/main/docs/TESTING.md), [LIMITS.md](https://github.com/x86sim/x86sim/blob/main/docs/LIMITS.md)):

- **The runner.** `ubuntu-24.04` works, with no KVM or GPU. Kernel 6.11 or newer is recommended. Ubuntu 24.04's 6.8 kernel runs, but slower (`linux-generic-hwe-24.04` fixes that). Each booted device takes about 2.5–3 GB of memory.
- **Disk and cache.** It needs about 45 GB free while the runtime unpacks and about 30 GB after. On GitHub's hosted runners it puts this on `/mnt`. The runtime "is about 30 GB unpacked, more than GitHub's default 10 GB cache per repository". Without a bigger cache, each run downloads and unpacks it, which takes 10–20 minutes.
- **Its own caveat:** "Not run yet: the action on GitHub's hosted runners (no job boots a device there: it would take most of an hour and the runtime does not fit the default cache)."
- **What it runs:**
  - hosted unit tests (`--app`), logic tests (`--test-bundle`), XCUITest (`--ui-test-runner`), and a Swift package's tests built on the spot (`--spm`);
  - sharding over a pool of devices, coverage, result bundles, and screen recordings of failed UI tests;
  - `spawn`, as in `simctl spawn` ([PARITY.md](https://github.com/x86sim/x86sim/blob/main/docs/PARITY.md)). That is how a Rust `cargo test` binary for `aarch64-apple-ios-sim` would run inside a device, as `xcrun simctl spawn` does on a Mac. Not verified.
- **Rust apps** build for `aarch64-apple-ios-sim` with the Darwin SDK and `ld64.lld`. Its test corpus covers "UIKit through objc2, Tauri 2, Dioxus mobile, Bevy" ([BUILDING-APPS.md](https://github.com/x86sim/x86sim/blob/main/docs/BUILDING-APPS.md)).
- **Networking.** An app on a device reaches the host's loopback; [#596](https://github.com/x86sim/x86sim/issues/596) proposes an opt-in network namespace to stop that. So an isolated test server on the runner is reachable from the app.
- **Hosts.** x86-64 only. arm64 hosts "aren't supported right now, and it isn't on the roadmap" ([#261](https://github.com/x86sim/x86sim/issues/261)).
- **Known gaps:** no camera, no Allocations/Leaks instruments, some open crash issues with specific apps.

### Frostline in CI

From [ci.md](https://github.com/Crowd-Volt/frostline/blob/main/docs/ci.md) and its README:

- **Where it runs.** It targets `ubuntu-24.04-arm` and runs the simulator's arm64 code "directly on the CPU, with no emulation".
- **Each hosted job** installs about 250 MB of kit (cached) and downloads Apple's 8.5 GB runtime. Caching the runtime "measured slower than downloading it". `make-room` deletes preinstalled SDKs to free the 36 GB the install needs.
- **Measured times.** On a private repository's 2-vCPU runner, a whole job took 7 min 47 s to 9 min 47 s. On a public repository's 4-vCPU runner, the first flow passed about 7 min 20 s after the runner started.
- **Inputs.** It takes `xctest-products` (the output of `build-for-testing`), an `app`, and Maestro `flows`. It can comment on the PR with results and a recording.
- **Limits:**
  - alpha;
  - iOS 26.5 only;
  - iPhone 17, 17 Pro Max, Air, 16 and 16 Plus only, no iPad;
  - "3D, Metal, games, maps: Partial: everything is drawn on the CPU, and some of these apps draw wrongly or crash";
  - "not a sandbox: run apps you trust".
- **Builds.** Its docs assume the app is built with Xcode on a Mac. Its compatibility page notes that 4 of a 10-app corpus were built on Linux.

### Building what the simulator runs

A simulator test run needs an `.app` and test bundles built for `arm64-apple-ios-simulator`. On Linux that needs the iOS Simulator SDK, which is only in `Xcode.xip`. Downloading `Xcode.xip` takes an Apple ID, so CI can't fetch it unattended ([builds note](macos-builds-on-linux.md#1-compiling-against-the-macos-sdk)). x86Sim's `dev setup sdk --xip` and xtool both turn an `Xcode.xip` into the SDK. xtool doesn't run tests itself ([xtool#177](https://github.com/xtool-org/xtool/issues/177) is open). x86Sim's `x86sim dev test --spm` and its `xcodebuild` stand-in build test bundles and `.xctestrun` files on Linux. So a Linux-only iOS test job needs an SDK extracted from `Xcode.xip` and kept in private storage, the same prerequisite as building the iOS app on Linux.

### Real devices from Linux

Device clouds run XCTest on real iPhones and can be driven from a Linux job. [Firebase Test Lab](https://firebase.google.com/docs/test-lab/ios/run-xctest) takes a zip of `build-for-testing` output built for `iphoneos`. Its no-cost plan allows 5 physical-device test runs a day, and its paid plan charges $5 per device-hour after 30 free minutes a day ([quotas](https://firebase.google.com/docs/test-lab/usage-quotas-pricing)). The build still needs the iOS SDK, and the devices sit on Google's network, so they couldn't reach a test server on the runner. That rules it out for Horde's SSH-to-a-core tests. Corellium's virtual iPhones are an enterprise security product now (Cellebrite).

## macOS: running Mac code on Linux

**Darling.** Darling runs Mach-O programs on Linux without a VM, using its own reimplementations of Foundation, AppKit (Cocotron) and CoreAudio ([README](https://github.com/darlinghq/darling)).

- **arm64.** It has "initial ARM64 support" ([Q4 2026 update](https://blog.darlinghq.org/2026/11/08/development-update-q4-2026/); [darling#1753](https://github.com/darlinghq/darling/pull/1753), merged via #1818 in November 2026). On an arm64 host, arm64 programs run natively, so GitHub's `ubuntu-24.04-arm` is the right kind of machine.
- **arm64 programs on x86-64 hosts** are "a long shot, so please don't count on it". Today they run only through an external emulator ([CPU emulation](https://docs.darlinghq.org/cpu-emulation/index.html)).
- **Reported results.** GUI apps (Steam, VLC, DEVONthink, old games) now run ([Phoronix, 2026-12-20](https://www.phoronix.com/news/Darling-Old-macOS-Games-Linux)). One arm64 harness reports Swift + Foundation output byte-identical to macOS. It also reports that Swift↔AppKit works only when Apple's own AppKit is loaded from a macOS shared cache, not Darling's, and that a SwiftUI-era app (CotEditor) still crashes ([darling-arm64](https://github.com/xchemtina/darling-arm64)).
- **Tests.** No one reports running XCTest or Swift Testing bundles of an AppKit app under Darling. Tests that passed against a reimplemented AppKit wouldn't show that the app works on macOS anyway.

**arm64 macOS VMs on Linux.** These now boot:

- **reims-vgpu.** QEMU's `vmapple` machine with [reims-vgpu](https://github.com/steelbrain/reims-vgpu) and its Ambrosia firmware runs macOS 14–27 under KVM on arm64 Linux, and under TCG emulation on x86-64. `reims-ctl` restores macOS from an IPSW on Linux ([docs/qemu.md](https://github.com/steelbrain/reims-vgpu/blob/master/docs/qemu.md)). Its KVM runs so far were on Apple silicon running Asahi Linux.
- **Bare-metal non-Apple hosts.** [vmapple-cli](https://github.com/Lakr233/vmapple-cli) boots macOS 13–27 on an NVIDIA DGX Spark. [apple-silicon-anyos-project](https://github.com/medfa12/apple-silicon-anyos-project) reaches Setup Assistant on Google Axion bare metal. Both need bare-metal KVM and an Armv9 CPU with pointer authentication, and the first says outright that "cloud Arm VMs, including GitHub's arm64 runners, have no nested KVM".
- **GitHub's answer** on [runner-images#14062](https://github.com/actions/runner-images/issues/14062) (2026-08-20): "the ARM64 hosted fleet doesn't surface a nested KVM device". A December 2026 comment on [#14549](https://github.com/actions/runner-images/issues/14549) confirms `/dev/kvm` is gone from the current arm images.
- **Emulated on x86-64 (TCG).** The best documented run boots macOS 27 to SSH in about two minutes on an 8-core Ryzen ([experiment-macOS-arm64-on-linux-x86](https://github.com/steelbrain/experiment-macOS-arm64-on-linux-x86), status 2026-11-11). It is "research code, not a virtual-machine product", and every instruction after boot is emulated too. A Swift test suite would then build and run in an emulated CPU on a 4-vCPU runner, starting from a 30+ GB installed VM disk that the job has to restore or fetch each time.

**x86-64 macOS VMs** (OSX-KVM style, which simbox wraps) run under KVM on x86 Linux, but stop at macOS 26: "macOS Tahoe will be the final release for Intel Macs". These repos build with Xcode 27 (`xcode-27` runners; AeroSpace's `.swift-version` is 6.4.3), which needs macOS 27.

**The license.** The macOS license allows macOS VMs only "on each Mac Computer you own or control that is already running the Apple Software" ([macOS 27 SLA](https://www.apple.com/legal/sla/docs/macOS27.pdf) §2.B(iii)). Every macOS VM above runs on non-Apple hardware, on top of being impractical in hosted CI.

**So, for macOS, the only faithful runtime is macOS on Apple hardware.** Linux can type-check and link against the real SDK (`cargo clippy --target aarch64-apple-darwin`, or a Swift build for `arm64-apple-macosx` with xtool) and run the code that doesn't need Apple frameworks. That is all.

## Apple's license terms

Simulators come under the same Xcode and Apple SDKs Agreement as the SDKs (§2.2.A, §2.5, §2.7: Apple-branded hardware only), covered in [the builds note](macos-builds-on-linux.md#apples-license-terms). Every iOS-simulator project above says so itself. x86Sim recommends: "To be completely safe, build and ship your releases on Apple hardware… and use x86Sim to develop and test". Running tests on Linux has the same license status as building there. It is the same decision for Eli, and this note doesn't change it. This is not legal advice.

## Recommendation

### Horde

- **macOS: no change to what runs where.**
  - Linux is already the main test surface: `check` runs `just test`, and `e2e (linux)` runs the scenarios.
  - Once building against the SDK on Linux is accepted, add `cargo clippy --target aarch64-apple-darwin` (xmac SDK) to the required Linux checks. That catches macOS build and lint breaks without a Mac.
  - `just test` on macOS and the macOS e2e need a Mac. Keep them in the one `macos` job as advisory, per the builds note.
- **iOS: add runtime tests, starting with a spike.** This is the "iOS tests we can't do" part, and it is now possible.
  1. Build the simulator bundle on the Mac once (`scripts/bundle-ios sim`) and use it as the job's input. That keeps the `Xcode.xip` question out of the spike.
  2. Try it in a throwaway workflow on both simulators:
     - x86Sim on `ubuntu-24.04`: iPad and iPhone, the wider XCTest support, its Rust/objc2 corpus. But its action has never run on hosted runners, and the runtime doesn't fit the cache.
     - Frostline on `ubuntu-24.04-arm`: measured on hosted runners at 7–10 minutes. But it is iPhone and iOS 26.5 only, and its Metal is "partial". Horde's deployment target is 18.0, so 26.5 is fine.
  3. Success means the app launches, draws a terminal pane through Metal, and passes a scripted drive. The drive adds a machine whose command starts an isolated core over a localhost SSH server on the runner, as `docs/ios.md` "Testing" does by hand, then attaches a pane and types. Measure the job's wall time.
  4. If one passes, add an advisory `ios (simulator)` job. Write the drive as an XCUITest bundle or a Maestro flow so that either simulator, or a Mac, can run it.
  5. Moving the build itself to Linux comes later. It needs the iOS Simulator SDK from `Xcode.xip` in private storage, plus Linux stand-ins for `bundle-ios`'s `xcrun`, `actool` (or a committed `Assets.car`, as the macOS bundle does), `plutil` and `codesign`.
- **Rust unit tests on the iOS simulator** (`cargo test --target aarch64-apple-ios-sim` run through `spawn`) add little. The iOS logic modules already run on the host, and the untested part is the UIKit host, which only a launched app exercises.

### AeroSpace

- No Linux runtime path. All 476 tests need `AppBundle`, which links AppKit.
- The tests are in-memory model tests, so a future macOS userland on Linux could run them. Darling on `ubuntu-24.04-arm` is the candidate, if it ever runs Swift Testing bundles against Apple's AppKit. That is a watch item, not a project.
- Not recommended: splitting a platform-neutral core out of `AppBundle` so it builds on Linux. AeroSpace is a fork that follows upstream, and that refactor would conflict with every upstream merge.
- Linux can compile-check it, through xtool once building on Linux is accepted, and run `swiftlint`. The test suite, the CLI checks and `test-install.sh` stay on macOS.
- AeroSpace already made its macOS test job best effort on 2026-12-21 ([#18](https://github.com/eli0shin/AeroSpace/pull/18), `8bac4785`). The job still runs `./test.sh` on every PR and push to `main`, but no merge or release waits for it. That is the macOS half of this recommendation, already done.

### MacParakeet

- No Linux runtime path: the suites need CoreML, AVFoundation, CoreAudio and AppKit.
- In principle, most of `MacParakeetCore`'s frameworks exist in the iOS simulator. Only AppKit (7 files) and the CoreAudio device APIs (5 files) are macOS-only. So its tests could be ported to run in x86Sim. Not recommended: it's a fork, and audio capture and device handling differ between iOS and macOS, so a pass there says little about the Mac app.
- The tests stay on macOS. Linux compile-checks them later, as with AeroSpace.

### Running the macOS tests off GitHub's pool

Linux can't run these tests. If advisory macOS jobs report too late, the remaining option is Apple hardware outside GitHub's pool:

- **A self-hosted runner on a Mac Eli owns.** GitHub warns: "We recommend that you only use self-hosted runners with private repositories", because fork PRs run their code there ([add runners](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners), [secure use](https://docs.github.com/en/actions/reference/security/secure-use)). These repos are public. Their PRs come from same-repo branches, so such a job would need to run only on `push` and on PRs whose head is in the repository. Each job would get a fresh macOS VM ([Tart](https://github.com/cirruslabs/tart), FSL-1.1, v2.43.0 on 2026-12-10, still maintained after Cirrus Labs joined OpenAI), and the runner would hold no secrets. It also puts CI load on that Mac. Not designed in detail here.
- **Paid hosted Macs that serve personal accounts:** Namespace ([builds note](macos-builds-on-linux.md#the-problem)).

## Next step

The Horde iOS simulator spike is the only Linux testing step with a real payoff today. It is new CI work in Horde, so it needs Eli's go-ahead before anything is built.

## How this was researched

Everything here comes from the projects' own READMEs, docs, releases and issues, and from GitHub's and Firebase's docs, read on 2026-12-21. Speeds, parity and the "measured" figures are the projects' own claims, and most are a few weeks old. The repo facts (test counts, imports, scripts) come from the local `main` checkouts of horde (`25be1e4`), AeroSpace (`8bac4785`) and macparakeet (`456848cc`), fetched the same day.

Nothing was run for this note. None of the simulators was booted, because x86Sim needs an x86-64 host and both need 36–45 GB of disk and an 8 GB download, which is too heavy for Eli's Mac. The spike above is the way to test them.

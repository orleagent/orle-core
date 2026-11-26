// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";

import {OstraRegistry} from "../../src/OstraRegistry.sol";
import {OstraVault} from "../../src/OstraVault.sol";
import {OstraVaultFactory} from "../../src/OstraVaultFactory.sol";
import {OstraVaultModule, MarketParams} from "../../src/OstraVaultModule.sol";
import {OstraVaultModuleV4} from "../../src/OstraVaultModuleV4.sol";
import {OstraVaultModuleV5} from "../../src/OstraVaultModuleV5.sol";
import {OstraVaultV5} from "../../src/OstraVaultV5.sol";
import {OstraUpgradeOwner} from "../../src/OstraUpgradeOwner.sol";
import {WotsSigner} from "../utils/WotsSigner.sol";
import {VaultStack} from "../utils/VaultStack.sol";

/// @dev Two trivial implementations to tell beacon states apart in the upgrade-owner test.
contract ImplA {
    function which() external pure returns (uint256) {
        return 1;
    }
}

contract ImplB {
    function which() external pure returns (uint256) {
        return 2;
    }
}

/// @notice HEY Research Lab review of ostraagent/ostra-robinhood at de38793. Run against a local anvil fork of Robinhood
///         Chain mainnet pinned at block FORK_BLOCK (FORK_URL points at the anvil node). Nothing here sends a
///         transaction to the live chain.
contract HeyReviewForkTest is Test {
    // deployments/robinhood-mainnet.json
    address internal constant BEACON = 0xE9F525B9EaeE48d13AEd28fE146F48f2832a18a0;
    address internal constant IMPL = 0x3687F57B2D9f045FC2146C7E65B1603609D08224;
    address internal constant MODULE = 0x405A0e88e3929A7A9EE01a5169DCd1D02d95C5EC;
    address internal constant MODULE_V4 = 0x8Bd6321Fe66cF9c62DEF909092dDC3bbadDd72a2;
    address internal constant MODULE_V5 = 0x77087290c97f59b667D85E7edb6B31A0A4C2E28B;
    address internal constant FACTORY = 0x043a15c514CFE2c797d33520bFF91a5DCdbf2979;
    address internal constant UPGRADE_OWNER = 0x55533a51d9bd9b06F2D179d919BB31995EF96E5e;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

    bytes32 internal constant MASTER = keccak256("HEY/REVIEW/master");
    bytes32 internal constant OWNER = keccak256("HEY/REVIEW/owner");
    bytes32 internal constant OWNER_B = keccak256("HEY/REVIEW/owner-b");
    bytes32 internal constant AGENT = keccak256("HEY/REVIEW/agent");
    bytes32 internal constant UPG = keccak256("HEY/REVIEW/upgrade-keys");
    address internal constant SUBMITTER = address(0x5EB);
    address internal constant PAYEE = address(0xBEEF);

    function setUp() public {
        vm.createSelectFork(vm.envString("FORK_URL"));
        assertEq(block.chainid, 4663);
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers (same key scheme as the repository's tests: WotsSigner, written against the SDK)
    // ---------------------------------------------------------------------------------------------

    function _seed(bytes32 keychain, uint64 index) internal pure returns (bytes32) {
        return WotsSigner.deriveSeed(MASTER, keychain, index);
    }

    function _signed(OstraVault vault, bytes32 keychain, uint8 action, bytes memory params)
        internal
        view
        returns (bytes32 next, bytes memory signature)
    {
        uint64 n = vault.nonce();
        next = WotsSigner.keyRoot(_seed(keychain, n + 1));
        signature = WotsSigner.sign(_seed(keychain, n), vault.spendMessage(action, next, params));
    }

    function _spend(OstraVault vault, bytes32 keychain, uint8 action, bytes memory params) internal {
        (bytes32 next, bytes memory signature) = _signed(vault, keychain, action, params);
        vm.prank(SUBMITTER, SUBMITTER);
        vault.spend(action, next, params, signature);
    }

    function _agentNonce(OstraVault vault) internal view returns (uint64 n) {
        (, n,,,) = vault.agentKey();
    }

    function _agent(OstraVault vault, uint8 action, bytes memory params) internal {
        uint64 n = _agentNonce(vault);
        bytes32 next = WotsSigner.keyRoot(_seed(AGENT, n + 1));
        bytes memory sig = WotsSigner.sign(_seed(AGENT, n), vault.agentSpendMessage(action, next, params));
        vm.prank(SUBMITTER, SUBMITTER);
        vault.spendAsAgent(action, next, params, sig);
    }

    function _stack() internal returns (OstraVaultFactory factory) {
        (factory,) = VaultStack.deploy(address(new OstraRegistry()));
    }

    // ---------------------------------------------------------------------------------------------
    // 1. The deployed code is this commit's code
    // ---------------------------------------------------------------------------------------------

    /// @notice Compiles the commit's contracts with the live constructor arguments AT the live addresses (so every
    ///         immutable, address(this) included, is the same) and compares the runtime code byte for byte.
    function test_deployedRuntimeCodeIsTheCommitsCode() public {
        OstraVault live = OstraVault(IMPL);
        OstraVault.Externals memory e = OstraVault.Externals({
            batchSettlement: address(live.BATCH_SETTLEMENT()),
            poolManager: address(live.POOL_MANAGER()),
            registry: address(live.REGISTRY()),
            identityRegistry: address(live.IDENTITY_REGISTRY()),
            module: live.MODULE(),
            moduleV4: live.MODULE_V4(),
            moduleV5: live.MODULE_V5()
        });
        assertEq(e.module, MODULE);
        assertEq(e.moduleV4, MODULE_V4);
        assertEq(e.moduleV5, MODULE_V5);
        _sameCode("OstraVault.sol:OstraVault", abi.encode(e), IMPL);

        OstraVaultModuleV5 m5 = OstraVaultModuleV5(MODULE_V5);
        _sameCode(
            "OstraVaultModuleV5.sol:OstraVaultModuleV5",
            abi.encode(
                address(m5.FACTORY()),
                m5.MODULE_V4(),
                address(m5.POOL()),
                m5.POOL_CODEHASH(),
                address(m5.USDG()),
                address(m5.IDENTITY_REGISTRY()),
                address(m5.PAD())
            ),
            MODULE_V5
        );
        assertEq(address(m5.FACTORY()), FACTORY);

        // DELAY is the only immutable; keyRoot is storage, so any valid root gives the same runtime code.
        bytes32 root = OstraUpgradeOwner(UPGRADE_OWNER).keyRoot();
        uint256 delay = OstraUpgradeOwner(UPGRADE_OWNER).DELAY();
        assertEq(delay, 72 hours);
        _sameCode("OstraUpgradeOwner.sol:OstraUpgradeOwner", abi.encode(root, delay), UPGRADE_OWNER);

        _sameCode("OstraVaultFactory.sol:OstraVaultFactory", abi.encode(BEACON), FACTORY);
    }

    function _sameCode(string memory artifact, bytes memory args, address where) internal {
        bytes memory liveCode = where.code;
        assertGt(liveCode.length, 0);
        deployCodeTo(artifact, args, where);
        assertEq(keccak256(where.code), keccak256(liveCode), artifact);
    }

    /// @notice Who controls what, on chain, at the pinned block.
    function test_liveControlFacts() public view {
        assertEq(UpgradeableBeacon(BEACON).implementation(), IMPL);
        assertEq(UpgradeableBeacon(BEACON).owner(), UPGRADE_OWNER);
        assertEq(OstraVaultFactory(FACTORY).BEACON(), BEACON);
        assertEq(OstraVault(IMPL).VERSION(), 5);
        assertEq(OstraUpgradeOwner(UPGRADE_OWNER).DELAY(), 72 hours);
        assertEq(OstraUpgradeOwner(UPGRADE_OWNER).nonce(), 4);
        for (uint64 id = 0; id < 5; ++id) {
            assertEq(OstraUpgradeOwner(UPGRADE_OWNER).getCall(id).eta, 0, "nothing scheduled");
        }
    }

    // ---------------------------------------------------------------------------------------------
    // 2. Initializers, direct calls, storage
    // ---------------------------------------------------------------------------------------------

    function test_implementationAndModulesRefuseDirectUse() public {
        // The implementation's initializer is disabled and its own key root is zero.
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        OstraVault(IMPL).initialize(USDG, bytes32(uint256(1)), address(0));
        assertEq(OstraVault(IMPL).keyRoot(), bytes32(0));
        // Every module entry point refuses a direct call.
        vm.expectRevert(OstraVaultModuleV5.OnlyDelegated.selector);
        OstraVaultModuleV5(MODULE_V5).runPriors(35, "", IERC20(USDG), false, false);
        vm.expectRevert(OstraVaultModuleV5.OnlyDelegated.selector);
        OstraVaultModuleV5(MODULE_V5).onLockOn();
        vm.expectRevert(OstraVaultModuleV5.OnlyDelegated.selector);
        OstraVaultModuleV5(MODULE_V5).agent(0, bytes32(0), "", "", false);
        vm.expectRevert(OstraVaultModuleV4.OnlyDelegated.selector);
        OstraVaultModuleV4(MODULE_V4).runVenue(26, "", IERC20(USDG));
        vm.expectRevert(OstraVaultModuleV4.OnlyDelegated.selector);
        OstraVaultModuleV4(MODULE_V4).guard(2, "", IERC20(USDG));
        vm.expectRevert(OstraVaultModuleV4.OnlyDelegated.selector);
        OstraVaultModuleV4(MODULE_V4).trip(3, address(1), 0, IERC20(USDG));
        vm.expectRevert(OstraVaultModule.OnlyDelegated.selector);
        OstraVaultModule(MODULE).runMorpho(17, "", IERC20(USDG));
        vm.expectRevert(OstraVaultModule.OnlyDelegated.selector);
        OstraVaultModule(MODULE).guard(2, "", IERC20(USDG));
        // The modules hold no code path that self-destructs (checked on their runtime code: no SELFDESTRUCT opcode
        // outside PUSH data).
        assertFalse(_hasOpcode(MODULE.code, 0xff));
        assertFalse(_hasOpcode(MODULE_V4.code, 0xff));
        assertFalse(_hasOpcode(MODULE_V5.code, 0xff));
        assertFalse(_hasOpcode(IMPL.code, 0xff));
    }

    function _hasOpcode(bytes memory code, uint8 op) internal pure returns (bool) {
        for (uint256 i = 0; i < code.length; ++i) {
            uint8 c = uint8(code[i]);
            if (c == op) return true;
            if (c >= 0x60 && c <= 0x7f) i += c - 0x5f; // skip PUSH1..PUSH32 data
        }
        return false;
    }

    /// @notice A live v5 vault's sequential slots hold what the getters read (the layout the five implementations
    ///         share), and the three namespaced layouts sit at their ERC-7201 slots.
    function test_liveVaultStorageMatchesTheLayout() public {
        address v = vm.envAddress("LIVE_VAULT");
        OstraVault vault = OstraVault(v);
        assertEq(address(uint160(uint256(vm.load(v, bytes32(uint256(2)))))), address(vault.token()));
        assertEq(vm.load(v, bytes32(uint256(3))), vault.initialKeyRoot());
        assertEq(vm.load(v, bytes32(uint256(5))), vault.keyRoot());
        uint256 s6 = uint256(vm.load(v, bytes32(uint256(6))));
        assertEq(uint64(s6), vault.nonce());
        assertEq(address(uint160(s6 >> 64)), vault.crank());
        assertEq(uint32(s6 >> 224), vault.recoveryRound());
        // EIP712's fallback strings are unused (short name and version): slots 0 and 1 are empty.
        assertEq(vm.load(v, bytes32(uint256(0))), bytes32(0));
        assertEq(vm.load(v, bytes32(uint256(1))), bytes32(0));
        assertEq(
            OstraVaultV5.SLOT,
            keccak256(abi.encode(uint256(keccak256("ostra.vault.v5")) - 1)) & ~bytes32(uint256(0xff))
        );
    }

    // ---------------------------------------------------------------------------------------------
    // 3. Low: an agent spend that fails can land (Morpho 17-22, Enter 26) and still use the policy budget
    // ---------------------------------------------------------------------------------------------

    /// @notice L-1, fixed: an agent Repay whose Morpho call fails reverts, so the agent key stays and the policy budget
    ///         is not charged (before the fix it landed: the nonce moved on and the budget was charged `maxAssets`).
    function test_LOW_agentRepayThatFailsLandsAndUsesTheBudget() public {
        OstraVaultFactory factory = _stack();
        OstraVault a = OstraVault(factory.createVault(USDG, WotsSigner.keyRoot(_seed(OWNER, 0)), address(0)));
        OstraVault b = OstraVault(factory.createVault(USDG, WotsSigner.keyRoot(_seed(OWNER_B, 0)), address(0)));
        deal(USDG, address(a), 1_000e6);
        // Each links the other (no lock: at once).
        _spend(a, OWNER, 16, abi.encode(address(b)));
        _spend(b, OWNER_B, 16, abi.encode(address(a)));
        // The agent key may Repay only, at most 100 USDG a spend and a day.
        bytes32 root = WotsSigner.keyRoot(_seed(AGENT, _agentNonce(a) + 1));
        _spend(a, OWNER, 31, abi.encode(root, uint64(block.timestamp + 30 days)));
        OstraVaultV5.Policy memory p;
        p.actions = uint64(1) << 22;
        p.perTx = 100e6;
        p.daily = 100e6;
        _spend(a, OWNER, 29, abi.encode(p));
        assertEq(a.budgetAvailable(), 100e6);

        // b has no debt on this (any) market: the repay can only fail (ZeroAmount inside runMorpho).
        MarketParams memory m = MarketParams({
            loanToken: USDG, collateralToken: address(0xC0), oracle: address(0x0A), irm: address(0x1A), lltv: 0.86e18
        });
        bytes memory params = abi.encode(m, uint256(50e6), uint256(0), address(b), uint256(100e6));
        uint64 agentNonce = _agentNonce(a);
        uint256 balance = IERC20(USDG).balanceOf(address(a));
        bytes32 next = WotsSigner.keyRoot(_seed(AGENT, agentNonce + 1));
        bytes memory sig = WotsSigner.sign(_seed(AGENT, agentNonce), a.agentSpendMessage(22, next, params));
        vm.expectRevert(OstraVaultModule.ZeroAmount.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        a.spendAsAgent(22, next, params, sig);
        assertEq(_agentNonce(a), agentNonce, "the failed agent spend reverted: its key stays");
        assertEq(IERC20(USDG).balanceOf(address(a)), balance, "nothing was repaid");
        assertEq(a.budgetAvailable(), 100e6, "and the budget is untouched");
    }

    /// @notice L-1, fixed: an agent Enter that fails (a venue not enabled) reverts and keeps the agent key.
    function test_agentEnterThatFailsReverts() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = _usdgVault(factory, OWNER);
        _spend(v, OWNER, 31, abi.encode(WotsSigner.keyRoot(_seed(AGENT, _agentNonce(v) + 1)), uint64(block.timestamp + 30 days)));
        _spend(v, OWNER, 29, abi.encode(_pol(uint64(1) << 26, 100e6, 100e6)));
        bytes memory params = abi.encode(uint8(3), SPARK, uint256(10e6), uint256(0));
        uint64 agentNonce = _agentNonce(v);
        bytes32 next = WotsSigner.keyRoot(_seed(AGENT, agentNonce + 1));
        bytes memory sig = WotsSigner.sign(_seed(AGENT, agentNonce), v.agentSpendMessage(26, next, params));
        vm.expectRevert(OstraVaultModuleV4.NotEnabled.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spendAsAgent(26, next, params, sig);
        assertEq(_agentNonce(v), agentNonce, "the agent key stays");
    }

    // ---------------------------------------------------------------------------------------------
    // 4. Low: a spend that can no longer land strands the owner's one-time key
    // ---------------------------------------------------------------------------------------------

    /// @notice A SetAgentKey (31) signed with expiry E reverts for good once now + (lock delay) >= E, and a SetOrder
    ///         (33) once its endAt passes. The SDK refuses to sign another message with the same key index (a second
    ///         signature would make the key forgeable), so the vault's owner key is stuck until a guardian recovery.
    ///         Under the lock a guardian or the withdrawal address can still sweep the balance home with `guard`;
    ///         with no lock and no guardians the vault is frozen.
    /// @dev L-2, fixed: once its expiry has passed, the owner's SetAgentKey lands as a no-op (SpendExpired) and the key
    ///      moves on; an owner SetOrder whose endAt has passed does the same. An agent key's expired order still reverts.
    function test_LOW_anExpiredSignedSpendStrandsTheKey() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = OstraVault(factory.createVault(USDG, WotsSigner.keyRoot(_seed(OWNER, 0)), address(0)));
        deal(USDG, address(v), 1_000e6);
        bytes32 root = WotsSigner.keyRoot(_seed(AGENT, 1));
        bytes memory params = abi.encode(root, uint64(block.timestamp + 1 hours));
        (bytes32 next, bytes memory sig) = _signed(v, OWNER, 31, params);
        // The transaction is delayed (relayer down, congestion): two hours later it lands and changes nothing.
        vm.warp(block.timestamp + 2 hours);
        uint64 n = v.nonce();
        vm.expectEmit(address(v));
        emit OstraVaultModuleV5.SpendExpired(31);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(31, next, params, sig);
        assertEq(v.nonce(), n + 1, "the spend landed");
        assertEq(v.keyRoot(), next, "the owner's key moved on");
        (bytes32 agentRoot,,,,) = v.agentKey();
        assertEq(agentRoot, bytes32(0), "no agent key was set");

        // The same for an owner's SetOrder whose end has passed.
        OstraVaultModuleV5.OrderParams memory o = OstraVaultModuleV5.OrderParams({
            kind: 3, venueKind: 0, target: PAYEE, amount: 1e6, threshold: 0, interval: 1 hours, runs: 10,
            endAt: uint64(block.timestamp + 1 hours)
        });
        bytes memory orderParams = abi.encode(o);
        (next, sig) = _signed(v, OWNER, 33, orderParams);
        vm.warp(block.timestamp + 1 hours);
        vm.expectEmit(address(v));
        emit OstraVaultModuleV5.SpendExpired(33);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(33, next, orderParams, sig);
        assertEq(v.nonce(), n + 2);
        vm.expectRevert(OstraVaultModuleV5.NoOrder.selector);
        v.runOrder(1);

        // An expiry that is only before the key's start (the lock's delay) still reverts: it may become valid.
        _spend(v, OWNER, 14, abi.encode(address(new ImplA()), LOCK_DELAY, uint128(50e6)));
        bytes memory early = abi.encode(root, uint64(block.timestamp + 1 hours));
        (next, sig) = _signed(v, OWNER, 31, early);
        vm.expectRevert(OstraVaultModuleV5.BadParams.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(31, next, early, sig);
    }

    /// @notice L-2: an agent key's SetOrder whose end has passed reverts and keeps the agent key.
    function test_anAgentsExpiredOrderReverts() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = _usdgVault(factory, OWNER);
        _spend(v, OWNER, 29, abi.encode(_pol(uint64(1) << 33, 10e6, 100e6)));
        _spend(v, OWNER, 30, abi.encode(uint8(1), bytes32(uint256(uint160(PAYEE))), true));
        _spend(v, OWNER, 31, abi.encode(WotsSigner.keyRoot(_seed(AGENT, _agentNonce(v) + 1)), uint64(block.timestamp + 30 days)));
        OstraVaultModuleV5.OrderParams memory o = OstraVaultModuleV5.OrderParams({
            kind: 3, venueKind: 0, target: PAYEE, amount: 1e6, threshold: 0, interval: 1 hours, runs: 10,
            endAt: uint64(block.timestamp)
        });
        bytes memory params = abi.encode(o);
        uint64 agentNonce = _agentNonce(v);
        bytes32 next = WotsSigner.keyRoot(_seed(AGENT, agentNonce + 1));
        bytes memory sig = WotsSigner.sign(_seed(AGENT, agentNonce), v.agentSpendMessage(33, next, params));
        vm.expectRevert(OstraVaultModuleV5.BadParams.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spendAsAgent(33, next, params, sig);
        assertEq(_agentNonce(v), agentNonce);
    }

    // ---------------------------------------------------------------------------------------------
    // 5. Low: OstraUpgradeOwner executes scheduled calls in any order (a superseded upgrade can roll back a newer one)
    // ---------------------------------------------------------------------------------------------

    function _uRoot(uint64 i) internal pure returns (bytes32) {
        return WotsSigner.keyRoot(WotsSigner.deriveSeed(MASTER, UPG, i));
    }

    function _schedule(OstraUpgradeOwner owner, uint64 i, address target, bytes memory data) internal returns (uint64) {
        bytes memory m = owner.message(owner.SCHEDULE(), owner.schedulePayload(target, data), _uRoot(i + 1));
        return owner.schedule(target, data, _uRoot(i + 1), WotsSigner.sign(WotsSigner.deriveSeed(MASTER, UPG, i), m));
    }

    function test_LOW_aSupersededUpgradeCanBeExecutedAfterTheNewerOne() public {
        OstraUpgradeOwner owner = new OstraUpgradeOwner(_uRoot(0), 72 hours);
        address a = address(new ImplA());
        address b = address(new ImplB());
        UpgradeableBeacon beacon = new UpgradeableBeacon(a, address(owner));
        // Day 0: upgrade to A is scheduled. Day 1: the team prefers B and schedules it, without cancelling A.
        uint64 idA = _schedule(owner, 0, address(beacon), abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)));
        vm.warp(block.timestamp + 1 days);
        uint64 idB = _schedule(owner, 1, address(beacon), abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        // Day 4: B is executed (anyone may) ...
        vm.warp(block.timestamp + 72 hours);
        vm.prank(address(0xA77AC4E5));
        owner.execute(idB, abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        assertEq(beacon.implementation(), b);
        // ... and A, the older call to the same beacon, can no longer run (L-3, fixed): the beacon stays on B.
        vm.prank(address(0xA77AC4E5));
        vm.expectRevert(OstraUpgradeOwner.Superseded.selector);
        owner.execute(idA, abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)));
        assertEq(beacon.implementation(), b, "the newer upgrade stays");
        assertEq(owner.executedUpTo(address(beacon)), idB + 1);
    }

    /// @notice L-3: calls executed in the order they were scheduled both run; another target is not affected.
    function test_upgradeOwnerRunsCallsInOrder() public {
        OstraUpgradeOwner owner = new OstraUpgradeOwner(_uRoot(0), 72 hours);
        address a = address(new ImplA());
        address b = address(new ImplB());
        UpgradeableBeacon beacon = new UpgradeableBeacon(a, address(owner));
        UpgradeableBeacon other = new UpgradeableBeacon(a, address(owner));
        uint64 idB = _schedule(owner, 0, address(beacon), abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        uint64 idA = _schedule(owner, 1, address(beacon), abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)));
        uint64 idO = _schedule(owner, 2, address(other), abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        vm.warp(block.timestamp + 72 hours);
        owner.execute(idB, abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        owner.execute(idA, abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)));
        assertEq(beacon.implementation(), a);
        owner.execute(idO, abi.encodeCall(UpgradeableBeacon.upgradeTo, (b)));
        assertEq(other.implementation(), b);
    }

    // ---------------------------------------------------------------------------------------------
    // 6. Checks that hold (no finding)
    // ---------------------------------------------------------------------------------------------

    /// @notice An upgrade-owner signature names chain id, contract, nonce, action, target, calldata hash and next
    ///         root: the same signature is refused on another owner contract, for other calldata, or replayed.
    function test_upgradeOwnerSignatureIsBoundToItsPayload() public {
        OstraUpgradeOwner o1 = new OstraUpgradeOwner(_uRoot(0), 72 hours);
        OstraUpgradeOwner o2 = new OstraUpgradeOwner(_uRoot(0), 72 hours);
        address a = address(new ImplA());
        address b = address(new ImplB());
        UpgradeableBeacon beacon = new UpgradeableBeacon(a, address(o1));
        bytes memory data = abi.encodeCall(UpgradeableBeacon.upgradeTo, (b));
        bytes memory m = o1.message(o1.SCHEDULE(), o1.schedulePayload(address(beacon), data), _uRoot(1));
        bytes memory sig = WotsSigner.sign(WotsSigner.deriveSeed(MASTER, UPG, 0), m);
        // Another owner contract with the same key: refused (address(this) is in the message).
        vm.expectRevert(OstraUpgradeOwner.WotsSignatureInvalid.selector);
        o2.schedule(address(beacon), data, _uRoot(1), sig);
        // Other calldata, another target, another next root: refused.
        vm.expectRevert(OstraUpgradeOwner.WotsSignatureInvalid.selector);
        o1.schedule(address(beacon), abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)), _uRoot(1), sig);
        vm.expectRevert(OstraUpgradeOwner.WotsSignatureInvalid.selector);
        o1.schedule(address(o2), data, _uRoot(1), sig);
        vm.expectRevert(OstraUpgradeOwner.WotsSignatureInvalid.selector);
        o1.schedule(address(beacon), data, _uRoot(2), sig);
        // Accepted once; the same bytes again are refused (the key rotated).
        uint64 id = o1.schedule(address(beacon), data, _uRoot(1), sig);
        vm.expectRevert(OstraUpgradeOwner.WotsSignatureInvalid.selector);
        o1.schedule(address(beacon), data, _uRoot(1), sig);
        // Not before DELAY, not with other calldata, not after GRACE.
        vm.warp(block.timestamp + 72 hours - 1);
        vm.expectRevert(OstraUpgradeOwner.TooEarly.selector);
        o1.execute(id, data);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(OstraUpgradeOwner.WrongCalldata.selector);
        o1.execute(id, abi.encodeCall(UpgradeableBeacon.upgradeTo, (a)));
        vm.warp(block.timestamp + 14 days + 1);
        vm.expectRevert(OstraUpgradeOwner.Expired.selector);
        o1.execute(id, data);
    }

    /// @notice The agent key can never use an action outside AGENT_ACTIONS: a policy naming one is refused.
    function test_aPolicyCannotGrantTheAgentAForbiddenAction() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = OstraVault(factory.createVault(USDG, WotsSigner.keyRoot(_seed(OWNER, 0)), address(0)));
        uint64 allowed = OstraVaultModuleV5(OstraVault(UpgradeableBeacon(factory.BEACON()).implementation()).MODULE_V5())
            .AGENT_ACTIONS();
        for (uint8 a = 0; a < 64; ++a) {
            if (allowed >> a & 1 == 1) continue;
            OstraVaultV5.Policy memory p;
            p.actions = uint64(1) << a;
            bytes memory params = abi.encode(p);
            (bytes32 next, bytes memory sig) = _signed(v, OWNER, 29, params);
            vm.expectRevert(OstraVaultModuleV5.BadParams.selector);
            vm.prank(SUBMITTER, SUBMITTER);
            v.spend(29, next, params, sig);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // 7. Walkthrough points 2, 3 and 5
    // ---------------------------------------------------------------------------------------------

    address internal constant SPARK = 0xde770c84FE66E063336b31737cFE9790f18c4087;
    uint32 internal constant LOCK_DELAY = 72 hours;

    function _usdgVault(OstraVaultFactory factory, bytes32 keychain) internal returns (OstraVault v) {
        v = OstraVault(factory.createVault(USDG, WotsSigner.keyRoot(_seed(keychain, 0)), address(0)));
        deal(USDG, address(v), 1_000e6);
    }

    function _pol(uint64 actions, uint128 perTx, uint128 daily) internal pure returns (OstraVaultV5.Policy memory p) {
        p.actions = actions;
        p.perTx = perTx;
        p.daily = daily;
        p.maxDebt = 100e6;
        p.maxTerm = 30 days;
        p.maxFeeBps = 100;
        p.coverBps = 5_000;
        p.vouchPerAgent = 10e6;
        p.vouchTotal = 20e6;
        p.maxPremiumBps = 50;
    }

    function _pendingAt(OstraVault v) internal view returns (uint64 at) {
        (,, at) = v.policy();
    }

    function _lockedVault() internal returns (OstraVault v, address withdrawal, OstraVaultV5.Policy memory base) {
        OstraVaultFactory factory = _stack();
        v = _usdgVault(factory, OWNER);
        withdrawal = address(new ImplA()); // any account with code
        base = _pol(uint64(1) << 0 | uint64(1) << 3, 10e6, 100e6);
        _spend(v, OWNER, 29, abi.encode(base));
        _spend(v, OWNER, 14, abi.encode(withdrawal, LOCK_DELAY, uint128(50e6)));
        assertTrue(v.lockActive());
    }

    function _oneLooser(OstraVaultV5.Policy memory base, uint256 i) internal pure returns (OstraVaultV5.Policy memory l) {
        l = abi.decode(abi.encode(base), (OstraVaultV5.Policy)); // a copy, not an alias
        // Every other field tightened, so only field i loosens.
        l.perTx = base.perTx - 1;
        l.daily = base.daily - 1;
        l.maxDebt = base.maxDebt - 1;
        l.maxTerm = base.maxTerm - 1;
        l.maxFeeBps = base.maxFeeBps - 1;
        l.coverBps = base.coverBps - 1;
        l.vouchPerAgent = base.vouchPerAgent - 1;
        l.vouchTotal = base.vouchTotal - 1;
        l.maxPremiumBps = base.maxPremiumBps - 1;
        if (i == 0) l.actions = base.actions | uint64(1) << 1;
        else if (i == 1) l.perTx = base.perTx + 1;
        else if (i == 2) l.daily = base.daily + 1;
        else if (i == 3) l.maxDebt = base.maxDebt + 1;
        else if (i == 4) l.maxTerm = base.maxTerm + 1;
        else if (i == 5) l.maxFeeBps = base.maxFeeBps + 1;
        else if (i == 6) l.coverBps = 0; // no cover needed: the loosest
        else if (i == 7) l.coverBps = base.coverBps + 1;
        else if (i == 8) l.repayLead = 2 days;
        else if (i == 9) (l.repayKind, l.repayVenue) = (3, SPARK);
        else if (i == 10) l.vouchPerAgent = base.vouchPerAgent + 1;
        else if (i == 11) l.vouchTotal = base.vouchTotal + 1;
        else if (i == 12) l.maxPremiumBps = base.maxPremiumBps + 1;
    }

    /// @notice Point 5 (policy): under the lock every field of a policy, loosened alone while every other field is
    ///         tighter, waits the lock's delay; only a change that loosens nothing is at once.
    function test_underTheLockNoPolicyLooseningPassesAsATightening() public {
        (OstraVault v,, OstraVaultV5.Policy memory base) = _lockedVault();
        for (uint256 i = 0; i < 13; ++i) {
            _spend(v, OWNER, 29, abi.encode(_oneLooser(base, i)));
            assertEq(_pendingAt(v), block.timestamp + LOCK_DELAY, string.concat("a loosening waits, field ", vm.toString(i)));
            (OstraVaultV5.Policy memory inForce,,) = v.policy();
            assertEq(inForce.perTx, base.perTx, string.concat("the policy in force is unchanged, field ", vm.toString(i)));
            _spend(v, OWNER, 15, ""); // the owner drops it again
        }
        OstraVaultV5.Policy memory tight = _oneLooser(base, 0);
        tight.actions = base.actions;
        _spend(v, OWNER, 29, abi.encode(tight));
        assertEq(_pendingAt(v), 0, "a pure tightening is at once");
        (OstraVaultV5.Policy memory now_,,) = v.policy();
        assertEq(now_.perTx, base.perTx - 1);
    }

    /// @notice Point 5 (allowlist, agent key, venue): each waits the lock's delay; the agent key's expiry is at most
    ///         90 days from now and must be after the key starts.
    function test_underTheLockEntriesTheAgentKeyAndVenuesWait() public {
        (OstraVault v,,) = _lockedVault();
        _spend(v, OWNER, 30, abi.encode(uint8(1), bytes32(uint256(uint160(PAYEE))), true));
        (bool on, uint64 from) = v.allowEntry(1, bytes32(uint256(uint160(PAYEE))));
        assertFalse(on);
        assertEq(from, block.timestamp + LOCK_DELAY);

        bytes32 root = WotsSigner.keyRoot(_seed(AGENT, 1));
        bytes memory tooLong = abi.encode(root, uint64(block.timestamp + 90 days + 1));
        (bytes32 next, bytes memory sig) = _signed(v, OWNER, 31, tooLong);
        vm.expectRevert(OstraVaultModuleV5.BadParams.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(31, next, tooLong, sig);
        bytes memory beforeStart = abi.encode(root, uint64(block.timestamp + LOCK_DELAY));
        (next, sig) = _signed(v, OWNER, 31, beforeStart);
        vm.expectRevert(OstraVaultModuleV5.BadParams.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(31, next, beforeStart, sig);
        _spend(v, OWNER, 31, abi.encode(root, uint64(block.timestamp + 90 days)));
        (,, uint64 agentFrom,, bool agentOn) = v.agentKey();
        assertFalse(agentOn);
        assertEq(agentFrom, block.timestamp + LOCK_DELAY);

        _spend(v, OWNER, 25, abi.encode(uint8(3), SPARK, true));
        (bool enabled,, bool venueOn, uint64 venueFrom) = v.venueOf(3, SPARK);
        assertTrue(enabled);
        assertFalse(venueOn);
        assertEq(venueFrom, block.timestamp + LOCK_DELAY);
    }

    /// @notice Point 5 (lock): a higher limit, a shorter delay, another withdrawal address and turning it off all wait;
    ///         a longer delay with a lower limit is at once.
    function test_underTheLockOnlyATighterLockIsAtOnce() public {
        (OstraVault v, address withdrawal,) = _lockedVault();
        bytes[4] memory looser = [
            abi.encode(withdrawal, LOCK_DELAY, uint128(50e6 + 1)),
            abi.encode(withdrawal, uint32(36 hours), uint128(1)),
            abi.encode(address(new ImplB()), uint32(96 hours), uint128(1)),
            abi.encode(address(0), uint32(0), uint128(0))
        ];
        for (uint256 i = 0; i < looser.length; ++i) {
            _spend(v, OWNER, 14, looser[i]);
            (, uint64 lockAt,,) = v.pendingChanges();
            assertEq(lockAt, block.timestamp + LOCK_DELAY, "a looser lock waits");
            assertEq(v.withdrawalLock().withdrawal, withdrawal);
            assertEq(v.withdrawalLock().dailyLimit, 50e6);
            _spend(v, OWNER, 15, "");
        }
        _spend(v, OWNER, 14, abi.encode(withdrawal, uint32(96 hours), uint128(10e6)));
        assertEq(v.withdrawalLock().dailyLimit, 10e6, "a tightening is at once");
        assertEq(v.withdrawalLock().delay, 96 hours);
    }

    /// @notice Point 3: a failed Priors (v5) or Morpho (v3) spend lands only for a transaction's own call from an
    ///         account with no code. An EIP-7702 account (code 0xef0100 || delegate) and a contract caller get the revert
    ///         and the key stays.
    function test_aFailedSpendLandsOnlyForAPlainEoa() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = _usdgVault(factory, OWNER);
        // PriorsLeave of an identity the vault does not own: it can only fail (NotOwnAgent, or the registry's own
        // revert for an id that does not exist).
        bytes memory leave = abi.encode(uint256(1));
        (bytes32 next, bytes memory sig) = _signed(v, OWNER, 38, leave);
        uint64 n = v.nonce();

        address delegated = address(0x7702);
        vm.etch(delegated, abi.encodePacked(hex"ef0100", address(0xD1E)));
        vm.expectRevert();
        vm.prank(delegated, delegated);
        v.spend(38, next, leave, sig);
        assertEq(v.nonce(), n, "an EIP-7702 account cannot land a failure");

        Relay relay = new Relay();
        vm.expectRevert();
        vm.prank(SUBMITTER, SUBMITTER);
        relay.send(v, 38, next, leave, sig);
        assertEq(v.nonce(), n, "a contract caller cannot land a failure");

        // Below the gas floor a plain EOA cannot land it either.
        vm.prank(SUBMITTER, SUBMITTER);
        vm.expectRevert(OstraVaultModuleV5.OutOfGas.selector);
        v.spend{gas: 1_500_000}(38, next, leave, sig);
        assertEq(v.nonce(), n);

        vm.recordLogs();
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(38, next, leave, sig);
        assertEq(v.nonce(), n + 1, "a plain EOA lands the failure");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool failed;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics[0] == OstraVaultModuleV5.PriorsFailed.selector) failed = true;
        }
        assertTrue(failed);

        // The same for a Morpho spend (v3 module): Redeem from a vault that is not a Morpho Vault V2.
        bytes memory redeem = abi.encode(address(0xBAD), uint256(1), uint256(0));
        (next, sig) = _signed(v, OWNER, 18, redeem);
        n = v.nonce();
        vm.expectRevert();
        vm.prank(delegated, delegated);
        v.spend(18, next, redeem, sig);
        assertEq(v.nonce(), n);
        vm.expectEmit(address(v));
        emit OstraVaultModule.MorphoFailed(18, OstraVaultModule.BadVault.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(18, next, redeem, sig);
        assertEq(v.nonce(), n + 1);
    }

    /// @notice Point 2: a recovery that completes while an owner spend is still in flight. The old key's spend can no
    ///         longer count (the key is no longer the vault's), and the new key signs at the same nonce: two keys, one
    ///         counting message each.
    function test_aRecoveryWhileASpendIsPendingNeverLetsOneKeyCountTwice() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = _usdgVault(factory, OWNER);
        address guardian = address(0x6A2D);
        _spend(v, OWNER, 6, abi.encode(guardian, true));
        _spend(v, OWNER, 7, abi.encode(uint8(1), uint32(36 hours)));
        uint64 n = v.nonce();
        // The owner signs a Transfer at nonce n with key n; it does not land yet.
        bytes memory params = abi.encode(PAYEE, uint256(1e6));
        (bytes32 next, bytes memory sig) = _signed(v, OWNER, 0, params);
        // The guardian recovers the vault to a new seed's first key.
        bytes32 newRoot = WotsSigner.keyRoot(_seed(OWNER_B, 0));
        vm.prank(guardian);
        v.supportRecovery(newRoot);
        vm.warp(block.timestamp + 36 hours);
        v.finishRecovery();
        assertEq(v.keyRoot(), newRoot);
        assertEq(v.nonce(), n, "the nonce runs on");
        // The old key's spend is refused for good.
        vm.expectRevert(OstraVault.WotsSignatureInvalid.selector);
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(0, next, params, sig);
        // The new key signs at nonce n and it counts.
        bytes32 next2 = WotsSigner.keyRoot(_seed(OWNER_B, 1));
        bytes memory sig2 = WotsSigner.sign(_seed(OWNER_B, 0), v.spendMessage(0, next2, params));
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(0, next2, params, sig2);
        assertEq(v.nonce(), n + 1);
        assertEq(IERC20(USDG).balanceOf(PAYEE), 1e6);
    }

    /// @notice Point 2: an order the agent key set stops with that key (revoked, replaced, or expired), and an owner
    ///         spend whose next root is the agent's root revokes the agent key.
    function test_agentOrdersDoNotOutliveTheirKey() public {
        OstraVaultFactory factory = _stack();
        OstraVault v = _usdgVault(factory, OWNER);
        _spend(v, OWNER, 29, abi.encode(_pol(uint64(1) << 0 | uint64(1) << 33, 10e6, 100e6)));
        _spend(v, OWNER, 30, abi.encode(uint8(1), bytes32(uint256(uint160(PAYEE))), true));
        _spend(v, OWNER, 31, abi.encode(WotsSigner.keyRoot(_seed(AGENT, _agentNonce(v) + 1)), uint64(block.timestamp + 30 days)));
        OstraVaultModuleV5.OrderParams memory o = OstraVaultModuleV5.OrderParams({
            kind: 3, venueKind: 0, target: PAYEE, amount: 1e6, threshold: 0, interval: 1 hours, runs: 10, endAt: 0
        });
        _agent(v, 33, abi.encode(o));
        v.runOrder(1);
        // Replaced by a new agent key: the order stops.
        _spend(v, OWNER, 31, abi.encode(WotsSigner.keyRoot(_seed(AGENT, _agentNonce(v) + 1)), uint64(block.timestamp + 30 days)));
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(OstraVaultModuleV5.NoOrder.selector);
        v.runOrder(1);
        // A new order of the new key; the owner's next root equal to the agent's current root ends the key and it.
        _agent(v, 33, abi.encode(o));
        (bytes32 agentRoot,,,,) = v.agentKey();
        bytes memory p = abi.encode(PAYEE, uint256(1));
        bytes memory sig = WotsSigner.sign(_seed(OWNER, v.nonce()), v.spendMessage(0, agentRoot, p));
        vm.prank(SUBMITTER, SUBMITTER);
        v.spend(0, agentRoot, p, sig);
        (bytes32 after_,,,,) = v.agentKey();
        assertEq(after_, bytes32(0));
        vm.expectRevert(OstraVaultModuleV5.NoOrder.selector);
        v.runOrder(2);
    }
}

/// @dev A contract that submits a signed spend (a "contract caller").
contract Relay {
    function send(OstraVault v, uint8 action, bytes32 next, bytes calldata params, bytes calldata sig) external {
        v.spend(action, next, params, sig);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {OstraVault} from "../src/OstraVault.sol";
import {OstraVaultFactory} from "../src/OstraVaultFactory.sol";
import {WotsSigner} from "./utils/WotsSigner.sol";

contract VaultToken is ERC20 {
    constructor() ERC20("Local Vault Dollar", "VLT") {
        _mint(msg.sender, 100 ether);
    }
}

contract VaultModuleStub {
    address public immutable MODULE_V4;

    constructor(address moduleV4) {
        MODULE_V4 = moduleV4;
    }
}

contract VaultTransferTest is Test {
    function testFactoryVaultTransfersWithAOneTimeKey() public {
        VaultToken token = new VaultToken();
        VaultModuleStub module = new VaultModuleStub(address(0));
        VaultModuleStub moduleV5 = new VaultModuleStub(address(module));
        address implementation = deployCode("OstraVault.sol:OstraVault", abi.encode(OstraVault.Externals({
            batchSettlement: address(0),
            poolManager: address(0),
            registry: makeAddr("registry"),
            identityRegistry: makeAddr("identity registry"),
            module: address(module),
            moduleV4: address(module),
            moduleV5: address(moduleV5)
        })));
        UpgradeableBeacon beacon = new UpgradeableBeacon(implementation, address(this));
        OstraVaultFactory factory = new OstraVaultFactory(address(beacon));

        bytes32 seed = keccak256("local vault test key");
        bytes32 firstRoot = WotsSigner.keyRoot(seed);
        bytes32 nextRoot = WotsSigner.keyRoot(keccak256("local vault test next key"));
        address crank = makeAddr("crank");
        address predicted = factory.vaultAddress(address(token), firstRoot, crank);
        token.transfer(predicted, 20 ether);
        OstraVault vault = OstraVault(factory.createVault(address(token), firstRoot, crank));
        assertEq(address(vault), predicted);

        address recipient = makeAddr("recipient");
        bytes memory params = abi.encode(recipient, 6 ether);
        bytes memory message = vault.spendMessage(0, nextRoot, params);
        vault.spend(0, nextRoot, params, WotsSigner.sign(seed, message));

        assertEq(token.balanceOf(recipient), 6 ether);
        assertEq(token.balanceOf(address(vault)), 14 ether);
        assertEq(vault.keyRoot(), nextRoot);
        assertEq(vault.nonce(), 1);
    }
}

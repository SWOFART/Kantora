// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title KantoraTreasuryGateHook
/// @notice Uniswap v4 beforeSwap hook enforcing an on-chain Kantora Treasury authorization permit.
/// @dev Deployed via CREATE2 with permission bits matching `Hooks.BEFORE_SWAP_FLAG` (0x0080).
contract KantoraTreasuryGateHook {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    uint256 private constant SECP256K1_HALF_N =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    address public immutable poolManager;
    address public immutable treasurySigner;
    address public immutable quoter;

    mapping(bytes32 => bool) public usedPermits;

    event TreasurySwapAuthorized(
        bytes32 indexed decisionId,
        bytes32 indexed poolId,
        address indexed router,
        bool zeroForOne,
        uint256 amountIn,
        uint256 maxAmountIn,
        uint256 expiry
    );

    error ZeroAddress();
    error OnlyPoolManager();
    error MissingTreasuryPermit();
    error PermitExpired(uint256 expiry, uint256 currentTimestamp);
    error DirectionMismatch();
    error ExactInputRequired();
    error AmountExceedsTreasuryLimit(uint256 amountIn, uint256 maxAmountIn);
    error PermitAlreadyUsed(bytes32 permitDigest);
    error InvalidSignatureLength();
    error InvalidSignatureV();
    error InvalidSignatureS();
    error InvalidTreasurySigner(address recovered, address expected);

    constructor(address _poolManager, address _treasurySigner, address _quoter) {
        if (_poolManager == address(0) || _treasurySigner == address(0)) {
            revert ZeroAddress();
        }
        poolManager = _poolManager;
        treasurySigner = _treasurySigner;
        quoter = _quoter;
    }

    function computePoolId(PoolKey calldata key) public pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    function computePermitDigest(
        bytes32 poolId,
        bytes32 decisionId,
        bool zeroForOne,
        uint256 maxAmountIn,
        uint256 expiry
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                address(this),
                poolId,
                decisionId,
                zeroForOne,
                maxAmountIn,
                expiry
            )
        );
    }

    function beforeSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        bytes calldata hookData
    ) external returns (bytes4, int256, uint24) {
        if (msg.sender != poolManager) {
            revert OnlyPoolManager();
        }

        // Allow read-only V4Quoter simulations without consuming a single-use Treasury permit.
        // V4Quoter unconditionally reverts after quoting inside unlockCallback and cannot settle tokens.
        if (sender == quoter && hookData.length == 0) {
            return (this.beforeSwap.selector, 0, 0);
        }

        if (hookData.length == 0) {
            revert MissingTreasuryPermit();
        }

        (
            bytes32 decisionId,
            bool permittedZeroForOne,
            uint256 maxAmountIn,
            uint256 expiry,
            bytes memory signature
        ) = abi.decode(hookData, (bytes32, bool, uint256, uint256, bytes));

        if (block.timestamp > expiry) {
            revert PermitExpired(expiry, block.timestamp);
        }
        if (params.zeroForOne != permittedZeroForOne) {
            revert DirectionMismatch();
        }
        if (params.amountSpecified >= 0) {
            revert ExactInputRequired();
        }

        uint256 amountIn = uint256(-params.amountSpecified);
        if (amountIn == 0 || amountIn > maxAmountIn) {
            revert AmountExceedsTreasuryLimit(amountIn, maxAmountIn);
        }

        bytes32 poolId = computePoolId(key);
        bytes32 digest = computePermitDigest(
            poolId,
            decisionId,
            permittedZeroForOne,
            maxAmountIn,
            expiry
        );

        if (usedPermits[digest]) {
            revert PermitAlreadyUsed(digest);
        }

        _verifySignature(digest, signature);
        usedPermits[digest] = true;

        emit TreasurySwapAuthorized(
            decisionId,
            poolId,
            sender,
            permittedZeroForOne,
            amountIn,
            maxAmountIn,
            expiry
        );

        return (this.beforeSwap.selector, 0, 0);
    }

    function _verifySignature(bytes32 digest, bytes memory signature) private view {
        if (signature.length != 65) {
            revert InvalidSignatureLength();
        }

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }

        if (v < 27) {
            v += 27;
        }
        if (v != 27 && v != 28) {
            revert InvalidSignatureV();
        }
        if (uint256(s) > SECP256K1_HALF_N) {
            revert InvalidSignatureS();
        }

        bytes32 ethSignedHash = keccak256(
            abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)
        );
        address recovered = ecrecover(ethSignedHash, v, r, s);
        if (recovered == address(0) || recovered != treasurySigner) {
            revert InvalidTreasurySigner(recovered, treasurySigner);
        }
    }
}

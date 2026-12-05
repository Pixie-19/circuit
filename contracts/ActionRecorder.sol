// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ActionRecorder
 * @notice CIRCUIT demo target. Records a policy-approved proposal hash and its risk score.
 *
 * Harmless by design: no ETH, no tokens, no external calls, no upgrade path.
 *
 * Only the governing account (a Bloxchain BasicAccount, fixed at deployment) may record.
 * That makes the stored state evidence of a governed call: a record can only exist if the
 * account executed `recordAction` through its own workflow. `recordedBy` is therefore
 * always the account, never an EOA.
 */
contract ActionRecorder {
    struct Record {
        bytes32 proposalHash;
        uint8 riskScore;
        address recordedBy;
        uint64 recordedAt;
    }

    /// @notice The only address allowed to record (the governing BasicAccount).
    address public immutable governor;

    Record[] private _records;

    /// @notice True once a proposal hash has been recorded. Each proposal records at most once.
    mapping(bytes32 => bool) public recorded;

    event ActionRecorded(
        uint256 indexed id,
        bytes32 indexed proposalHash,
        uint8 riskScore,
        address indexed recordedBy
    );

    error NotGovernor(address caller);
    error ZeroGovernor();
    error RiskScoreTooHigh(uint8 riskScore);
    error AlreadyRecorded(bytes32 proposalHash);
    error RecordNotFound(uint256 id);

    constructor(address governor_) {
        if (governor_ == address(0)) revert ZeroGovernor();
        governor = governor_;
    }

    /// @notice Records one approved proposal. Ids start at 1.
    /// @param proposalHash keccak256 of the canonical proposal JSON (computed off-chain).
    /// @param riskScore deterministic policy score, 0 (safe) to 100 (maximum risk).
    function recordAction(bytes32 proposalHash, uint8 riskScore) external returns (uint256 id) {
        if (msg.sender != governor) revert NotGovernor(msg.sender);
        if (riskScore > 100) revert RiskScoreTooHigh(riskScore);
        if (recorded[proposalHash]) revert AlreadyRecorded(proposalHash);

        recorded[proposalHash] = true;
        _records.push(
            Record({
                proposalHash: proposalHash,
                riskScore: riskScore,
                recordedBy: msg.sender,
                recordedAt: uint64(block.timestamp)
            })
        );
        id = _records.length;

        emit ActionRecorded(id, proposalHash, riskScore, msg.sender);
    }

    function recordCount() external view returns (uint256) {
        return _records.length;
    }

    /// @notice Returns record `id` (1-based).
    function getRecord(uint256 id) external view returns (Record memory) {
        if (id == 0 || id > _records.length) revert RecordNotFound(id);
        return _records[id - 1];
    }
}

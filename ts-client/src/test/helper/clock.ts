import { Connection } from "@solana/web3.js";
import {
  ActivationType,
  PoolType,
  VaultState,
  VaultPoint as AlphaVaultPoint,
  AlphaVault,
} from "../../alpha-vault";
import BN from "bn.js";
import { getSvm, warpToSlot, warpToTimestamp } from "./svm";

export interface VaultPoint {
  activationPoint: BN;
  depositingPoint: BN;
  startVestingPoint: BN;
  endVestingPoint: BN;
}

export const DLMM_SLOT_DELAY = Object.freeze({
  ACTIVATION: 35,
  DEPOSITING: 20,
  VESTING: 40,
  END: 50,
});

export const DAMM_SLOT_DELAY = Object.freeze({
  ACTIVATION: 15,
  DEPOSITING: 5,
  VESTING: 20,
  END: 30,
});

export const DAMMV2_SLOT_DELAY = Object.freeze({
  ACTIVATION: 15,
  DEPOSITING: 5,
  VESTING: 20,
  END: 30,
});

function getSlotDelay(poolType: PoolType) {
  if (poolType === PoolType.DLMM) return DLMM_SLOT_DELAY;
  if (poolType === PoolType.DAMMV2) return DAMMV2_SLOT_DELAY;
  return DAMM_SLOT_DELAY;
}

export async function createDummyPoint(
  connection: Connection,
  activationType: ActivationType,
  poolType: PoolType,
): Promise<VaultPoint> {
  const currentSlot = await connection.getSlot();

  const currentPoint =
    activationType === ActivationType.SLOT
      ? currentSlot
      : await connection.getBlockTime(currentSlot);
  const slotDelay = getSlotDelay(poolType);
  const bufferTime = activationType === ActivationType.SLOT ? 1000 : 1;

  return {
    activationPoint: new BN(currentPoint + slotDelay.ACTIVATION),
    depositingPoint: new BN(currentPoint + slotDelay.DEPOSITING),
    startVestingPoint: new BN(currentPoint + slotDelay.VESTING),
    endVestingPoint: new BN(currentPoint + slotDelay.END),
  };
}

export async function waitForState(
  connection: Connection,
  alphaVault: AlphaVault,
  vaultState: VaultState,
) {
  const {
    vaultPoint,
    vault: { activationType },
  } = alphaVault;
  let targetPoint: number | null = null;
  if (vaultState === VaultState.DEPOSITING) {
    targetPoint = vaultPoint.firstJoinPoint;
  } else if (vaultState === VaultState.PURCHASING) {
    targetPoint = vaultPoint.lastJoinPoint;
  } else if (vaultState === VaultState.LOCKING) {
    targetPoint = vaultPoint.lastBuyingPoint;
  } else if (vaultState === VaultState.VESTING) {
    targetPoint = vaultPoint.startVestingPoint;
  } else if (vaultState === VaultState.ENDED) {
    targetPoint = vaultPoint.endVestingPoint;
  }

  if (targetPoint !== null) {
    const svm = getSvm(connection);
    if (activationType === ActivationType.SLOT) {
      warpToSlot(svm, targetPoint + 1);
    } else {
      warpToTimestamp(svm, targetPoint + 1);
    }
  }

  await alphaVault.refreshState();
}

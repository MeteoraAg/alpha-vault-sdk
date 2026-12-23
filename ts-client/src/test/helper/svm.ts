import {
  FailedTransactionMetadata,
  LiteSVM,
  TransactionMetadata,
} from "litesvm";
import {
  address,
  getBase58Decoder,
  getBase58Encoder,
  getTransactionDecoder,
  lamports,
  type Address,
} from "@solana/kit";
import {
  AccountInfo,
  Connection,
  PublicKey,
  Signer,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { unpackAccount, unpackMint } from "@solana/spl-token";
import { LBCLMM_PROGRAM_IDS } from "@meteora-ag/dlmm";
import path from "path";

export const ALPHA_VAULT_PROGRAM_ID = new PublicKey(
  "SNPmGgnywBvvrAKMLundzG6StojyHTHDLu7T4sdhP4k",
);
export const LB_CLMM_PROGRAM_ID = new PublicKey(
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
);
// The DLMM local build uses the mainnet program id since 0.13.0
LBCLMM_PROGRAM_IDS.localhost = LB_CLMM_PROGRAM_ID.toBase58();
export const DYNAMIC_AMM_PROGRAM_ID = new PublicKey(
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB",
);
export const MERCURIAL_VAULT_PROGRAM_ID = new PublicKey(
  "24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi",
);
export const METAPLEX_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
);
export const DAMM_V2_PROGRAM_ID = new PublicKey(
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
);

const SIMULATED_LAST_VALID_BLOCK_HEIGHT = Number.MAX_SAFE_INTEGER;
const ARTIFACTS_DIR = path.resolve(__dirname, "../../../../artifacts");

function toAddress(pubkey: PublicKey): Address {
  return address(pubkey.toBase58());
}

function artifactPath(name: string): string {
  return path.join(ARTIFACTS_DIR, name);
}

export class SvmTransactionError extends Error {
  readonly logs: string[];

  constructor(message: string, logs: string[]) {
    super(message);
    this.name = "SvmTransactionError";
    this.logs = logs;
  }
}

function failedTransactionError(
  result: FailedTransactionMetadata,
): SvmTransactionError {
  const logs = result.meta().logs();
  const logText = logs.join("\n");
  let message = result.err().toString();
  if (!message.includes("custom program error:")) {
    const match = logText.match(/custom program error: (0x[0-9a-fA-F]+|\d+)/);
    if (match) {
      message += ` (custom program error: ${match[1]})`;
    }
  }
  return new SvmTransactionError(
    `Transaction failed: ${message}\nLogs:\n${logText}`,
    logs,
  );
}

export function initializeSVM(): LiteSVM {
  const svm = new LiteSVM()
    .withBlockhashCheck(false)
    .withTransactionHistory(0n)
    .withNativeMints();
  svm.warpToSlot(0n);
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  svm.setClock(clock);

  svm.addProgramFromFile(
    toAddress(ALPHA_VAULT_PROGRAM_ID),
    artifactPath("alpha_vault.so"),
  );
  svm.addProgramFromFile(
    toAddress(LB_CLMM_PROGRAM_ID),
    artifactPath("lb_clmm.so"),
  );
  svm.addProgramFromFile(
    toAddress(DYNAMIC_AMM_PROGRAM_ID),
    artifactPath("dynamic_amm.so"),
  );
  svm.addProgramFromFile(
    toAddress(MERCURIAL_VAULT_PROGRAM_ID),
    artifactPath("dynamic_vault.so"),
  );
  svm.addProgramFromFile(
    toAddress(METAPLEX_PROGRAM_ID),
    artifactPath("metaplex.so"),
  );
  svm.addProgramFromFile(
    toAddress(DAMM_V2_PROGRAM_ID),
    artifactPath("cp_amm.so"),
  );

  return svm;
}

const svmByConnection = new WeakMap<object, LiteSVM>();

export function getSvm(connection: Connection): LiteSVM {
  const svm = svmByConnection.get(connection as object);
  if (!svm) {
    throw new Error("Connection is not backed by LiteSVM");
  }
  return svm;
}

export function setAccount(
  svm: LiteSVM,
  pubkey: PublicKey,
  owner: PublicKey,
  data: Uint8Array,
): void {
  const space = BigInt(data.length);
  svm.setAccount({
    address: toAddress(pubkey),
    programAddress: toAddress(owner),
    data,
    executable: false,
    lamports: lamports(svm.minimumBalanceForRentExemption(space)),
    space,
  });
}

export function warpToSlot(svm: LiteSVM, slot: number | bigint): void {
  svm.warpToSlot(BigInt(slot));
}

export function warpToTimestamp(
  svm: LiteSVM,
  timestamp: number | bigint,
): void {
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(timestamp);
  svm.setClock(clock);
}

function decodeFilterBytes(memcmp: {
  bytes: string;
  encoding?: "base58" | "base64";
}): Buffer {
  if (memcmp.encoding === "base64") {
    return Buffer.from(memcmp.bytes, "base64");
  }
  return Buffer.from(getBase58Encoder().encode(memcmp.bytes));
}

function toAccountInfo(account: {
  exists?: boolean;
  data?: ArrayLike<number>;
  executable?: boolean;
  lamports?: bigint;
  programAddress?: string;
}): AccountInfo<Buffer> | null {
  if (account.exists === false) {
    return null;
  }
  return {
    data: Buffer.from(account.data ?? []),
    executable: Boolean(account.executable),
    lamports: Number(account.lamports ?? 0n),
    owner: new PublicKey(account.programAddress!),
    rentEpoch: 0,
  };
}

export class LiteSvmConnection {
  readonly commitment = "confirmed";
  readonly rpcEndpoint = "litesvm";

  constructor(readonly svm: LiteSVM) {}

  private currentSlot(): number {
    return Number(this.svm.getClock().slot);
  }

  private getAccountInfoSync(pubkey: PublicKey): AccountInfo<Buffer> | null {
    return toAccountInfo(this.svm.getAccount(toAddress(pubkey)));
  }

  async getAccountInfo(pubkey: PublicKey): Promise<AccountInfo<Buffer> | null> {
    return this.getAccountInfoSync(pubkey);
  }

  async getAccountInfoAndContext(pubkey: PublicKey) {
    return {
      context: { slot: this.currentSlot() },
      value: this.getAccountInfoSync(pubkey),
    };
  }

  async getMultipleAccountsInfo(
    pubkeys: PublicKey[],
  ): Promise<(AccountInfo<Buffer> | null)[]> {
    return pubkeys.map((pubkey) => this.getAccountInfoSync(pubkey));
  }

  async getMultipleAccountsInfoAndContext(pubkeys: PublicKey[]) {
    return {
      context: { slot: this.currentSlot() },
      value: pubkeys.map((pubkey) => this.getAccountInfoSync(pubkey)),
    };
  }

  async getMultipleAccounts(pubkeys: PublicKey[]) {
    return this.getMultipleAccountsInfoAndContext(pubkeys);
  }

  async getParsedAccountInfo(pubkey: PublicKey) {
    const accountInfo = this.getAccountInfoSync(pubkey);
    const context = { slot: this.currentSlot() };
    if (!accountInfo) {
      return { context, value: null };
    }
    if (pubkey.equals(SYSVAR_CLOCK_PUBKEY)) {
      const clock = this.svm.getClock();
      return {
        context,
        value: {
          ...accountInfo,
          data: {
            program: "sysvar",
            parsed: {
              info: {
                slot: Number(clock.slot),
                unixTimestamp: Number(clock.unixTimestamp),
                epoch: Number(clock.epoch),
                epochStartTimestamp: Number(clock.epochStartTimestamp),
                leaderScheduleEpoch: Number(clock.leaderScheduleEpoch),
              },
              type: "clock",
            },
            space: accountInfo.data.length,
          },
        },
      };
    }
    return { context, value: accountInfo };
  }

  async getProgramAccounts(
    programId: PublicKey,
    config?: { filters?: any[]; dataSlice?: any },
  ) {
    const filters = config?.filters ?? [];
    return this.svm
      .getProgramAccounts(toAddress(programId))
      .map((account) => ({
        pubkey: new PublicKey(account.address),
        account: toAccountInfo(account)!,
      }))
      .filter(({ account }) =>
        filters.every((filter) => {
          if ("dataSize" in filter) {
            return account.data.length === filter.dataSize;
          }
          if ("memcmp" in filter) {
            const expected = decodeFilterBytes(filter.memcmp);
            const offset = filter.memcmp.offset;
            if (account.data.length < offset + expected.length) {
              return false;
            }
            return account.data
              .subarray(offset, offset + expected.length)
              .equals(expected);
          }
          return false;
        }),
      );
  }

  async getSlot(): Promise<number> {
    return this.currentSlot();
  }

  async getBlockHeight(): Promise<number> {
    return this.currentSlot();
  }

  async getBlockTime(): Promise<number> {
    return Number(this.svm.getClock().unixTimestamp);
  }

  async getLatestBlockhash() {
    return {
      blockhash: this.svm.latestBlockhash(),
      lastValidBlockHeight: SIMULATED_LAST_VALID_BLOCK_HEIGHT,
    };
  }

  async getMinimumBalanceForRentExemption(dataLength: number): Promise<number> {
    return Number(this.svm.minimumBalanceForRentExemption(BigInt(dataLength)));
  }

  async getBalance(pubkey: PublicKey): Promise<number> {
    return Number(this.svm.getBalance(toAddress(pubkey)) ?? 0n);
  }

  async getTokenSupply(mintAddress: PublicKey) {
    const accountInfo = this.getAccountInfoSync(mintAddress);
    if (!accountInfo) {
      throw new Error(`Mint account ${mintAddress.toBase58()} not found`);
    }
    const mint = unpackMint(mintAddress, accountInfo, accountInfo.owner);
    const amount = mint.supply;
    const uiAmount =
      mint.decimals > 0
        ? Number(amount) / Math.pow(10, mint.decimals)
        : Number(amount);
    return {
      context: { slot: this.currentSlot() },
      value: {
        amount: amount.toString(),
        decimals: mint.decimals,
        uiAmount,
        uiAmountString: uiAmount.toString(),
      },
    };
  }

  async getTokenAccountBalance(tokenAddress: PublicKey) {
    const accountInfo = this.getAccountInfoSync(tokenAddress);
    if (!accountInfo) {
      throw new Error(`Token account ${tokenAddress.toBase58()} not found`);
    }
    const tokenAccount = unpackAccount(tokenAddress, accountInfo, accountInfo.owner);
    const mintAccountInfo = this.getAccountInfoSync(tokenAccount.mint);
    if (!mintAccountInfo) {
      throw new Error(`Mint account ${tokenAccount.mint.toBase58()} not found`);
    }
    const mint = unpackMint(tokenAccount.mint, mintAccountInfo, mintAccountInfo.owner);
    const amount = tokenAccount.amount;
    const uiAmount =
      mint.decimals > 0
        ? Number(amount) / Math.pow(10, mint.decimals)
        : Number(amount);
    return {
      context: { slot: this.currentSlot() },
      value: {
        amount: amount.toString(),
        decimals: mint.decimals,
        uiAmount,
        uiAmountString: uiAmount.toString(),
      },
    };
  }

  private sendSerialized(wire: Uint8Array): string {
    const result = this.svm.sendTransaction(getTransactionDecoder().decode(wire));
    if (result instanceof FailedTransactionMetadata) {
      throw failedTransactionError(result);
    }
    return getBase58Decoder().decode(result.signature());
  }

  private prepareAndSign(
    transaction: Transaction | VersionedTransaction,
    signers: Signer[],
  ): Uint8Array {
    if ("version" in transaction) {
      if (signers.length > 0) {
        transaction.sign(signers as any);
      }
      return transaction.serialize();
    }

    if (!transaction.feePayer) {
      transaction.feePayer = signers[0]?.publicKey ?? PublicKey.default;
    }
    if (!transaction.recentBlockhash) {
      transaction.recentBlockhash = this.svm.latestBlockhash();
    }
    if (signers.length > 0) {
      transaction.sign(...(signers as any));
    }
    return transaction.serialize();
  }

  async sendTransaction(
    transaction: Transaction | VersionedTransaction,
    signers: Signer[] = [],
  ): Promise<string> {
    return this.sendSerialized(this.prepareAndSign(transaction, signers));
  }

  async sendRawTransaction(
    rawTransaction: Buffer | Uint8Array | number[],
  ): Promise<string> {
    const wire =
      rawTransaction instanceof Uint8Array
        ? rawTransaction
        : Uint8Array.from(rawTransaction);
    return this.sendSerialized(wire);
  }

  async confirmTransaction() {
    return {
      context: { slot: this.currentSlot() },
      value: { err: null },
    };
  }

  async requestAirdrop(pubkey: PublicKey, lamportsAmount: number) {
    const result = this.svm.airdrop(
      toAddress(pubkey),
      lamports(BigInt(lamportsAmount)),
    );
    if (result instanceof FailedTransactionMetadata) {
      throw failedTransactionError(result);
    }
    if (result) {
      return getBase58Decoder().decode(result.signature());
    }
    return "";
  }

  async simulateTransaction(
    transaction: Transaction | VersionedTransaction,
    signers: Signer[] = [],
  ) {
    const wire = this.prepareAndSign(transaction, signers);
    const result = this.svm.simulateTransaction(
      getTransactionDecoder().decode(wire),
    );
    if (result instanceof FailedTransactionMetadata) {
      throw failedTransactionError(result);
    }
    const meta: TransactionMetadata = result.meta();
    return {
      context: { slot: this.currentSlot() },
      value: {
        err: null,
        logs: meta.logs(),
        unitsConsumed: Number(meta.computeUnitsConsumed()),
        accounts: null,
      },
    };
  }
}

export function createLiteSvmConnection(svm: LiteSVM): Connection {
  const connection = new LiteSvmConnection(svm);
  svmByConnection.set(connection, svm);
  return connection as unknown as Connection;
}

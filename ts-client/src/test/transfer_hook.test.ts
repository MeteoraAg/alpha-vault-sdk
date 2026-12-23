import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  ExtensionType,
  ExtraAccountMetaAccountDataLayout,
  ExtraAccountMetaLayout,
  getAccount,
  getAssociatedTokenAddressSync,
  getExtraAccountMetaAddress,
  getMintLen,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { ActivationType as DlmmActivationType } from "@meteora-ag/dlmm";
import BN from "bn.js";
import {
  ActivationType,
  AlphaVault,
  deriveAlphaVault,
  PoolType,
  PROGRAM_ID,
  VaultMode,
  VaultState,
  WhitelistMode,
} from "../alpha-vault";
import {
  airDropSol,
  connection,
  createBaseAndQuoteToken,
  keypair,
} from "./helper";
import { createDummyPoint, waitForState } from "./helper/clock";
import { createDLMMPoolWithAlphaVault, SEEDING_CONFIG } from "./helper/dlmm";
import { getSvm, setAccount } from "./helper/svm";

// Accepts any instruction data, so it works as a hook that approves every transfer
const HOOK_PROGRAM_ID = ComputeBudgetProgram.programId;

const DEPOSIT_AMOUNT = new BN(1_000_000);
const WITHDRAW_AMOUNT = new BN(400_000);
const BOUGHT_AMOUNT = new BN(5_000_000);

const accountKeySeed = (index: number) => [3, index];

/** Hook PDA seeded by the source, destination and authority of the transfer. */
const TRANSFER_ACCOUNTS_SEEDS = [0, 2, 3].flatMap(accountKeySeed);
/** Hook PDA seeded by the owner stored in the destination token account. */
const DESTINATION_OWNER_SEEDS = [4, 2, 32, 32];

async function createHookMint(hookSeeds: number[][]) {
  const mint = Keypair.generate();
  const space = getMintLen([ExtensionType.TransferHook]);
  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: keypair.publicKey,
        newAccountPubkey: mint.publicKey,
        space,
        lamports: await connection.getMinimumBalanceForRentExemption(space),
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeTransferHookInstruction(
        mint.publicKey,
        keypair.publicKey,
        HOOK_PROGRAM_ID,
        TOKEN_2022_PROGRAM_ID,
      ),
      createInitializeMint2Instruction(
        mint.publicKey,
        6,
        keypair.publicKey,
        null,
        TOKEN_2022_PROGRAM_ID,
      ),
    ),
    [keypair, mint],
  );

  const listLength = 4 + ExtraAccountMetaLayout.span * hookSeeds.length;
  const data = Buffer.alloc(12 + listLength);
  ExtraAccountMetaAccountDataLayout.encode(
    {
      instructionDiscriminator: Buffer.from([
        105, 37, 101, 197, 75, 251, 102, 26,
      ]).readBigUInt64LE(),
      length: listLength,
      extraAccountsList: {
        count: hookSeeds.length,
        extraAccounts: hookSeeds.map((seeds) => ({
          discriminator: 1,
          addressConfig: Uint8Array.from(
            { length: 32 },
            (_, i) => seeds[i] ?? 0,
          ),
          isSigner: false,
          isWritable: false,
        })),
      },
    },
    data,
  );
  setAccount(
    getSvm(connection),
    getExtraAccountMetaAddress(mint.publicKey, HOOK_PROGRAM_ID),
    HOOK_PROGRAM_ID,
    data,
  );

  return mint.publicKey;
}

async function createFundedVaultAccount(
  mint: PublicKey,
  vault: PublicKey,
  amount: BN,
) {
  const { address } = await getOrCreateAssociatedTokenAccount(
    connection,
    keypair,
    mint,
    vault,
    true,
    "confirmed",
    undefined,
    TOKEN_2022_PROGRAM_ID,
  );
  await mintTo(
    connection,
    keypair,
    mint,
    address,
    keypair,
    BigInt(amount.toString()),
    [],
    undefined,
    TOKEN_2022_PROGRAM_ID,
  );
  return address;
}

async function getUserBalance(mint: PublicKey) {
  const ata = getAssociatedTokenAddressSync(
    mint,
    keypair.publicKey,
    false,
    TOKEN_2022_PROGRAM_ID,
  );
  const { amount } = await getAccount(
    connection,
    ata,
    "confirmed",
    TOKEN_2022_PROGRAM_ID,
  );
  return new BN(amount.toString());
}

describe("Transfer hook with accounts derived from the transfer", () => {
  let alphaVault: AlphaVault;
  let quoteMint: PublicKey;
  let baseMint: PublicKey;

  beforeAll(async () => {
    await airDropSol(connection, keypair.publicKey, 10);

    const { baseToken, quoteToken } = await createBaseAndQuoteToken(
      connection,
      keypair,
    );
    const point = await createDummyPoint(
      connection,
      ActivationType.SLOT,
      PoolType.DLMM,
    );
    const pool = await createDLMMPoolWithAlphaVault(connection, keypair, {
      pool: {
        quoteMint: quoteToken,
        baseMint: baseToken,
        binStep: 10,
        feeBps: 10,
        activationType: DlmmActivationType.Slot,
        activationPoint: point.activationPoint,
        initialPrice: SEEDING_CONFIG.currentPrice,
      },
      vault: {
        vaultMode: VaultMode.PRORATA,
        whiteListMode: WhitelistMode.Permissionless,
        depositingPoint: point.depositingPoint,
        startVestingPoint: point.startVestingPoint,
        endVestingPoint: point.endVestingPoint,
        maxDepositingCap: 5,
        individualDepositingCap: 5,
        maxBuyingCap: 10,
      },
      opt: { cluster: "localhost" },
    });
    const [vaultKey] = deriveAlphaVault(
      keypair.publicKey,
      pool,
      new PublicKey(PROGRAM_ID["localhost"]),
    );

    alphaVault = await AlphaVault.create(connection, vaultKey, {
      cluster: "localhost",
    });
    await waitForState(connection, alphaVault, VaultState.DEPOSITING);
    await sendAndConfirmTransaction(
      connection,
      await alphaVault.deposit(DEPOSIT_AMOUNT, keypair.publicKey),
      [keypair],
    );
    await alphaVault.refreshState();

    // Point the vault at hook mints: the pool programs restrict which hook mints they accept
    quoteMint = await createHookMint([
      TRANSFER_ACCOUNTS_SEEDS,
      DESTINATION_OWNER_SEEDS,
    ]);
    baseMint = await createHookMint([
      TRANSFER_ACCOUNTS_SEEDS,
      DESTINATION_OWNER_SEEDS,
    ]);
    const { program, vault } = alphaVault;
    const data = await program.coder.accounts.encode("vault", {
      ...vault,
      quoteMint,
      baseMint,
      tokenVault: await createFundedVaultAccount(
        quoteMint,
        vaultKey,
        DEPOSIT_AMOUNT,
      ),
      tokenOutVault: await createFundedVaultAccount(
        baseMint,
        vaultKey,
        BOUGHT_AMOUNT,
      ),
      boughtToken: BOUGHT_AMOUNT,
    });
    setAccount(getSvm(connection), vaultKey, program.programId, data);

    alphaVault = await AlphaVault.create(connection, vaultKey, {
      cluster: "localhost",
    });
  });

  test("withdraw", async () => {
    await sendAndConfirmTransaction(
      connection,
      await alphaVault.withdraw(WITHDRAW_AMOUNT, keypair.publicKey),
      [keypair],
    );
    expect((await getUserBalance(quoteMint)).eq(WITHDRAW_AMOUNT)).toBe(true);
  });

  test("withdrawRemainingQuote", async () => {
    await waitForState(connection, alphaVault, VaultState.LOCKING);
    await sendAndConfirmTransaction(
      connection,
      await alphaVault.withdrawRemainingQuote(keypair.publicKey),
      [keypair],
    );
    expect((await getUserBalance(quoteMint)).eq(DEPOSIT_AMOUNT)).toBe(true);
  });

  test("claimToken", async () => {
    await waitForState(connection, alphaVault, VaultState.ENDED);
    await sendAndConfirmTransaction(
      connection,
      await alphaVault.claimToken(keypair.publicKey),
      [keypair],
    );
    expect((await getUserBalance(baseMint)).eq(BOUGHT_AMOUNT)).toBe(true);
  });
});

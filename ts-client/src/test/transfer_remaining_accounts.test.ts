import fs from "fs";
import {
  Connection,
  Keypair,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createEnableRequiredMemoTransfersInstruction,
  createInitializeMint2Instruction,
  createInitializeTransferHookInstruction,
  createMint,
  createReallocateInstruction,
  ExtensionType,
  getAssociatedTokenAddressSync,
  getMintLen,
  getOrCreateAssociatedTokenAccount,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  unpackMint,
} from "@solana/spl-token";
import { getTransferRemainingAccounts } from "../alpha-vault";

const connection = new Connection("http://127.0.0.1:8899", "confirmed");
const admin = Keypair.fromSecretKey(
  new Uint8Array(
    JSON.parse(
      fs.readFileSync(
        "../keys/localnet/admin-bossj3JvwiNK7pvjr149DqdtJxf2gdygbcmEPTkb2F1.json",
        "utf8",
      ),
    ),
  ),
);

describe("getTransferRemainingAccounts", () => {
  test("returns empty for SPL token", async () => {
    const mint = await createMint(
      connection,
      admin,
      admin.publicKey,
      null,
      6,
      Keypair.generate(),
      undefined,
      TOKEN_PROGRAM_ID,
    );
    const mintInfo = await connection.getAccountInfo(mint);
    const mintState = unpackMint(mint, mintInfo, mintInfo.owner);
    const dest = getAssociatedTokenAddressSync(mint, admin.publicKey);
    const accounts = await getTransferRemainingAccounts(
      connection,
      mint,
      TOKEN_PROGRAM_ID,
      mintState,
      dest,
    );
    expect(accounts).toEqual([]);
  });

  test("returns memo program for memo-transfer token account", async () => {
    const mint = await createMint(
      connection,
      admin,
      admin.publicKey,
      null,
      6,
      Keypair.generate(),
      undefined,
      TOKEN_2022_PROGRAM_ID,
    );
    const ata = await getOrCreateAssociatedTokenAccount(
      connection,
      admin,
      mint,
      admin.publicKey,
      false,
      "confirmed",
      undefined,
      TOKEN_2022_PROGRAM_ID,
    );
    const reallocIx = createReallocateInstruction(
      ata.address,
      admin.publicKey,
      [ExtensionType.MemoTransfer],
      admin.publicKey,
      [],
      TOKEN_2022_PROGRAM_ID,
    );
    const enableMemoIx = createEnableRequiredMemoTransfersInstruction(
      ata.address,
      admin.publicKey,
      [],
      TOKEN_2022_PROGRAM_ID,
    );
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(reallocIx, enableMemoIx),
      [admin],
    );
    const mintInfo = await connection.getAccountInfo(mint);
    const mintState = unpackMint(mint, mintInfo, mintInfo.owner);
    const accounts = await getTransferRemainingAccounts(
      connection,
      mint,
      TOKEN_2022_PROGRAM_ID,
      mintState,
      ata.address,
    );
    expect(accounts.length).toBe(1);
    expect(accounts[0].pubkey.toBase58()).toBe(
      "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    );
  });

  test("returns transfer hook program account for hook mint", async () => {
    const mintKp = Keypair.generate();
    const hookProgram = Keypair.generate().publicKey;
    const space = getMintLen([ExtensionType.TransferHook]);
    const lamports = await connection.getMinimumBalanceForRentExemption(space);
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mintKp.publicKey,
        space,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeTransferHookInstruction(
        mintKp.publicKey,
        admin.publicKey,
        hookProgram,
        TOKEN_2022_PROGRAM_ID,
      ),
      createInitializeMint2Instruction(
        mintKp.publicKey,
        6,
        admin.publicKey,
        null,
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    await sendAndConfirmTransaction(connection, tx, [admin, mintKp]);
    const mintInfo = await connection.getAccountInfo(mintKp.publicKey);
    const mintState = unpackMint(
      mintKp.publicKey,
      mintInfo,
      TOKEN_2022_PROGRAM_ID,
    );
    const dest = getAssociatedTokenAddressSync(
      mintKp.publicKey,
      admin.publicKey,
      false,
      TOKEN_2022_PROGRAM_ID,
    );
    const accounts = await getTransferRemainingAccounts(
      connection,
      mintKp.publicKey,
      TOKEN_2022_PROGRAM_ID,
      mintState,
      dest,
    );
    expect(accounts.length).toBe(1);
    expect(accounts[0].pubkey.equals(hookProgram)).toBe(true);
  });
});

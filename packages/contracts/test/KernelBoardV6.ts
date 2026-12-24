/**
 * The board suites written for v4 (and run against v5 in CI) run here against KernelBoardV6, so a plain
 * `npx hardhat test nodejs` (and its coverage) covers v6 too: v6 must keep everything v4/v5 promised. The query string
 * gives each suite its own module instance, apart from the copy that runs against v4.
 */
const suite = (file: string): Promise<unknown> => import(`./${file}?board=v6`);
process.env.BOARD = 'KernelBoardV6';
await suite('KernelBoardV4.ts');
await suite('DaoChain.ts');
await suite('VoiceMinterV2.ts');
delete process.env.BOARD;

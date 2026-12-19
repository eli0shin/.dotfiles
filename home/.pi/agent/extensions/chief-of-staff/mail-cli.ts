// pi-mail: the Chief of Staff's mail on this machine (mail.ts).
//   pi-mail exchange               one exchange round, the request on stdin;
//                                  the Chief's Pi runs it here through hc
//   pi-mail history                the Chief's mail in both directions, with
//                                  each message's status, oldest first
//   pi-mail history <session id>   one session's mail on this machine
//   pi-mail assignments            the Chief's assignments, open first, with
//                                  each one's status, owner and events
// Run by ~/.local/bin/pi-mail with Node, which strips the types.
import { chiefOfStaffRoot } from "./paths.ts";
import { allAssignments, isOpen } from "./assignments.ts";
import { exchange, isExchangeRequest, mailHistory, sessionMailHistory } from "./mail.ts";

const USAGE = `usage: pi-mail exchange   (the request on stdin)
       pi-mail history [<session id>]
       pi-mail assignments
`;

async function stdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main(args: string[]): Promise<number> {
  const root = chiefOfStaffRoot();
  const [command, ...rest] = args;
  if (command === "exchange" && rest.length === 0) {
    let request: unknown;
    try {
      request = JSON.parse(await stdin());
    } catch {
      request = undefined;
    }
    if (!isExchangeRequest(request)) {
      process.stderr.write("pi-mail: the exchange request on stdin is not readable\n");
      return 1;
    }
    process.stdout.write(`${JSON.stringify(await exchange(root, request))}\n`);
    return 0;
  }
  if (command === "assignments" && rest.length === 0) {
    const assignments = await allAssignments(root);
    const ordered = [...assignments.filter((item) => isOpen(item.status)), ...assignments.filter((item) => !isOpen(item.status))];
    process.stdout.write(`${JSON.stringify(ordered, null, 2)}\n`);
    return 0;
  }
  if (command === "history" && rest.length <= 1) {
    const history = rest[0] ? await sessionMailHistory(root, rest[0]) : await mailHistory(root);
    process.stdout.write(`${JSON.stringify(history, null, 2)}\n`);
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error: unknown) => {
  process.stderr.write(`pi-mail: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

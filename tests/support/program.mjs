// A program that is not pi and runs pi inside, with its own command line.
import { main } from "@earendil-works/pi-coding-agent";

await main(process.argv.slice(2));

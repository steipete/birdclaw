import { Command } from "commander";

// No Birdclaw option currently documents "" as a way to clear a field.
const allowEmpty = new Set<string>();

export class CliProgram extends Command {
	// Commander consumes even another flag as a required value. Check the original
	// tokens before it removes globals, collects repeats, or dispatches a command.
	override parseOptions(args: string[]) {
		checkArguments(this, args);
		return super.parseOptions(args);
	}
}

function checkArguments(command: Command, args: string[]) {
	const options = [...command.options];
	let position = 0;
	let literal = false;
	let helpFlag = false;
	let helpCommand = false;
	let problem: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (!literal && token === "--") {
			if (helpFlag || helpCommand) break;
			literal = true;
			continue;
		}
		if (!literal && (token === "--help" || token === "-h")) {
			helpFlag = true;
			continue;
		}
		const arg = command.registeredArguments[position];
		// A bare "-" is a stdin marker only where the operand defaults to stdin.
		const stdin = token === "-" && arg?.defaultValue === "-";
		if (!literal && !stdin && token.startsWith("-")) {
			const [flag] = token.split("=", 1);
			const option = options.find((o) => o.long === flag || o.short === token);
			const inline = token !== flag;
			// Commander also searches the tail after an unknown option for help,
			// including literal arguments after --.
			if (!option) {
				problem ??= `Unknown option ${flag}. Use -- before positional arguments starting with a dash.`;
				continue;
			}
			if (!option.required && !option.optional) {
				if (inline)
					problem ??= `${flag} does not take a value. Use ${flag} on its own.`;
				continue;
			}
			const value = inline ? token.slice(flag.length + 1) : args[i + 1];
			if (value === undefined || (!inline && value.startsWith("-"))) {
				problem ??= `${flag} needs a value. Use ${flag}=value for values starting with a dash, or -- before positional arguments.`;
				continue;
			}
			if (!value.trim() && !(value === "" && allowEmpty.has(flag))) {
				problem ??= `${flag} needs a value. Supply a nonblank value${option.mandatory ? "" : " or omit the option"}.`;
			}
			if (!inline) i++;
			continue;
		}
		if (
			!literal &&
			token === "help" &&
			command.commands.length &&
			!helpCommand &&
			!position
		) {
			helpCommand = true;
			continue;
		}
		const child = command.commands.find(
			(c) => c.name() === token || c.aliases().includes(token),
		);
		if (child && !position) {
			command = child;
			options.push(...command.options);
			continue;
		}
		if (helpCommand) {
			problem ??= "Unknown help topic. Run birdclaw --help to list commands.";
		}
		if (!token.trim()) {
			problem ??= `${arg?.name() ?? "command"} needs a value. Supply a nonblank argument.`;
		}
		if (!arg?.variadic) position++;
	}

	if (helpFlag || (helpCommand && !problem)) command.help();
	if (problem) command.error(problem);
}

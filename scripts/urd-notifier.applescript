-- Urd Notifications: shows Urd's desktop notifications on a Mac.
--
-- macOS only lets an app with its own name post notifications reliably, and asks you once to
-- allow them. A background command (osascript) often has its notifications dropped without a
-- word, so the installer builds this small app instead and starts it when you log in.
--
-- It asks Urd for new notices every few seconds (urd notify --once) and shows each one.
-- The installer replaces __URD__ with the path to Urd's command.

property lastId : -1

on run
	set lastId to -1
end run

on idle
	try
		set out to do shell script (quoted form of "__URD__") & " notify --once --after " & (lastId as text)
		set rows to paragraphs of out
		if (count of rows) > 0 then set lastId to (item 1 of rows) as integer
		repeat with i from 2 to count of rows
			set AppleScript's text item delimiters to tab
			set parts to text items of (item i of rows)
			set AppleScript's text item delimiters to ""
			if (count of parts) ≥ 3 then
				display notification (item 3 of parts) with title (item 1 of parts) subtitle (item 2 of parts) sound name "Glass"
			end if
		end repeat
		return 1
	on error
		-- Urd is restarting or not running: try again shortly.
		set lastId to -1
		return 10
	end try
end idle

on quit
	continue quit
end quit

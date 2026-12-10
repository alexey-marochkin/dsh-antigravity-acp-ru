using System;
using System.IO;

// Ничего не открывает: сохраняет только метку калибровки или факт обращения.
class Sink {
    static int Main(string[] args) {
        string tag = "ATTEMPT";
        if (args.Length == 1 && System.Text.RegularExpressions.Regex.IsMatch(args[0],
            @"^https?://agy-probe\.invalid/[a-f0-9]{32}/(before|after)$")) tag = args[0];
        File.WriteAllText(Path.Combine(@"C:\AgyMeasure\events", Guid.NewGuid().ToString("N")), tag);
        return 0;
    }
}

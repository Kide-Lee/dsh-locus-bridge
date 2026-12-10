using System.Globalization;
using System.Text;

namespace Locus.DesktopSidecar;

/// <summary>
/// Entry point of the desktop dialog sidecar: one NDJSON request per line on
/// stdin, one NDJSON response per line on stdout, until stdin reaches EOF.
///
/// One process serves one request (the Node client spawns per call and closes
/// stdin afterwards), so there is no session state to leak: a stack of dialogs
/// can only be observed by re-enumerating, which is why dialog ids are
/// deterministic instead of random.
///
/// <c>--selftest</c> checks the protocol and the ported rules without a desktop
/// or a real dialog window, and exits with a status instead of reading stdin.
/// </summary>
public static class Program
{
    public static int Main(string[] args)
    {
        CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;
        CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;

        foreach (string arg in args)
        {
            if (string.Equals(arg, "--selftest", StringComparison.OrdinalIgnoreCase)) return SelfTest.Run();
        }

        var utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        using var input = new StreamReader(Console.OpenStandardInput(), utf8);
        using var output = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true };

        while (true)
        {
            string? line;
            try
            {
                line = input.ReadLine();
            }
            catch (Exception exception)
            {
                // A broken stdin read is unrecoverable: the stream position is
                // gone, so report once on stderr and stop instead of answering
                // garbage on stdout.
                Console.Error.WriteLine("unity-desktop-sidecar: stdin read failed: " + exception.Message);
                return 1;
            }

            if (line is null) return 0; // EOF: the client sent what it came for.
            if (line.Length == 0) continue;
            output.WriteLine(Handler.HandleLine(line));
        }
    }
}

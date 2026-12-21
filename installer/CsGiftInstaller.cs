using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("CS GIFT")]
[assembly: AssemblyDescription("CS GIFT Desktop Installer & Launcher")]
[assembly: AssemblyCompany("CS GIFT")]
[assembly: AssemblyProduct("CS GIFT")]
[assembly: AssemblyCopyright("Copyright (c) CS GIFT")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace CsGiftLauncher
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, int wParam, int lParam);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateRoundRectRgn(int nLeftRect, int nTopRect, int nRightRect, int nBottomRect, int nWidthEllipse, int nHeightEllipse);
    }

    internal static class AppConfig
    {
        public const int RestartExitCode = 75;
        // Pin Node 24 LTS so every user runs the exact same engine & node:sqlite features as the dev machine
        public const string NodeVersion = "v24.24.0";

        // Encoded channel coordinates — never displayed anywhere in UI or error dialogs
        private static readonly string EncOwner = "c2hhaGFyaWFyLTc1";
        private static readonly string EncRepo = "Q1MtR2lmdA==";

        public static string Decode(string b64)
        {
            return Encoding.UTF8.GetString(Convert.FromBase64String(b64));
        }

        public static string LatestCommitApiUrl()
        {
            return "https://api.github.com/repos/" + Decode(EncOwner) + "/" + Decode(EncRepo) + "/commits/main";
        }

        public static string ReleaseArchiveUrl(string sha = null)
        {
            string refPart = !string.IsNullOrWhiteSpace(sha) ? sha.Trim() : "refs/heads/main";
            return "https://codeload.github.com/" + Decode(EncOwner) + "/" + Decode(EncRepo) + "/zip/" + refPart;
        }

        public static string NodeZipUrl()
        {
            return "https://nodejs.org/dist/" + NodeVersion + "/node-" + NodeVersion + "-win-x64.zip";
        }

        public static string OverrideRoot;
        public static int OverridePort;

        public static string InstallRoot()
        {
            if (!string.IsNullOrWhiteSpace(OverrideRoot))
                return Path.GetFullPath(OverrideRoot.Trim());
            string overrideDir = Environment.GetEnvironmentVariable("CSGIFT_INSTALL_ROOT");
            if (!string.IsNullOrWhiteSpace(overrideDir))
                return Path.GetFullPath(overrideDir.Trim());
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CS-GIFT");
        }

        public static int Port()
        {
            if (OverridePort > 1000 && OverridePort < 65535)
                return OverridePort;
            string raw = Environment.GetEnvironmentVariable("CSGIFT_PORT");
            int p;
            if (!string.IsNullOrWhiteSpace(raw) && int.TryParse(raw.Trim(), out p) && p > 1000 && p < 65535)
                return p;
            return 3847;
        }

        public static bool NoBrowserOpen()
        {
            return Environment.GetEnvironmentVariable("CSGIFT_NO_OPEN_BROWSER") == "1";
        }

        public static bool NoShortcuts()
        {
            return Environment.GetEnvironmentVariable("CSGIFT_NO_SHORTCUTS") == "1";
        }

        public static void ConfigureTls()
        {
            try
            {
                // TLS 1.2 (3072) | TLS 1.3 (12288)
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)12288;
            }
            catch
            {
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            }
        }

        public static bool IsServerReady(int port, int timeoutMs = 1200)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/status");
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode == 200;
                }
            }
            catch
            {
                return false;
            }
        }

        public static void OpenDashboardInBrowser(int port)
        {
            if (NoBrowserOpen()) return;
            try
            {
                Process.Start(new ProcessStartInfo("http://localhost:" + port) { UseShellExecute = true });
            }
            catch { }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            try { NativeMethods.SetProcessDPIAware(); } catch { }
            AppConfig.ConfigureTls();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool isSupervisor = false;
            bool forceInstall = false;
            bool headlessInstall = false;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--supervisor", StringComparison.OrdinalIgnoreCase)) isSupervisor = true;
                else if (string.Equals(a, "--reinstall", StringComparison.OrdinalIgnoreCase) || string.Equals(a, "--install", StringComparison.OrdinalIgnoreCase)) forceInstall = true;
                else if (string.Equals(a, "--headless-install", StringComparison.OrdinalIgnoreCase)) headlessInstall = true;
                else if (string.Equals(a, "--root", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) AppConfig.OverrideRoot = args[++i];
                else if (string.Equals(a, "--port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    int parsedPort;
                    if (int.TryParse(args[++i], out parsedPort)) AppConfig.OverridePort = parsedPort;
                }
            }

            if (isSupervisor)
            {
                bool createdNew;
                string mutexName = @"Local\CSGiftSupervisor_" + AppConfig.Port();
                using (Mutex mutex = new Mutex(true, mutexName, out createdNew))
                {
                    if (!createdNew) return;
                    Application.Run(new SupervisorTrayContext());
                }
                return;
            }

            int port = AppConfig.Port();
            string root = AppConfig.InstallRoot();
            string nodeExe = Path.Combine(root, "runtime", "node", "node.exe");
            string sfbotJs = Path.Combine(root, "app", "bin", "sfbot.js");
            string pwPkg = Path.Combine(root, "app", "node_modules", "playwright", "package.json");
            bool isInstalled = File.Exists(nodeExe) && File.Exists(sfbotJs) && File.Exists(pwPkg);

            if (!forceInstall && isInstalled && AppConfig.IsServerReady(port, 900))
            {
                AppConfig.OpenDashboardInBrowser(port);
                return;
            }

            if (headlessInstall)
            {
                InstallerEngine.RunFullInstallSync((pct, step, sub) =>
                {
                    Console.WriteLine("[" + pct + "%] " + step + " | " + sub);
                }, forceInstall || !isInstalled);
                return;
            }

            // Prevent accidental double-launch races if user double-clicks CS-GIFT-Setup.exe twice rapidly
            bool createdSetupMutex;
            using (Mutex setupMutex = new Mutex(true, @"Local\CSGiftSetupUI_" + port, out createdSetupMutex))
            {
                if (!createdSetupMutex)
                {
                    try
                    {
                        Process cur = Process.GetCurrentProcess();
                        foreach (Process p in Process.GetProcessesByName(cur.ProcessName))
                        {
                            if (p.Id != cur.Id && p.MainWindowHandle != IntPtr.Zero)
                            {
                                NativeMethods.SetForegroundWindow(p.MainWindowHandle);
                                break;
                            }
                        }
                    }
                    catch { }
                    return;
                }
                Application.Run(new InstallerForm(forceInstall || !isInstalled));
            }
        }
    }

    internal sealed class SupervisorTrayContext : ApplicationContext
    {
        private readonly NotifyIcon _tray;
        private Process _nodeProc;
        private volatile bool _quitting;
        private Thread _watchThread;

        public SupervisorTrayContext()
        {
            Icon appIcon = null;
            try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            if (appIcon == null) appIcon = SystemIcons.Application;

            int port = AppConfig.Port();
            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem openItem = new ToolStripMenuItem("Open CS GIFT Dashboard");
            openItem.Font = new Font(menu.Font, FontStyle.Bold);
            openItem.Click += (s, e) => AppConfig.OpenDashboardInBrowser(port);

            ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart Server");
            restartItem.Click += (s, e) => RestartNodeChild();

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit CS GIFT");
            exitItem.Click += (s, e) => ShutdownCleanly();

            menu.Items.Add(openItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(restartItem);
            menu.Items.Add(exitItem);

            _tray = new NotifyIcon
            {
                Icon = appIcon,
                Text = "CS GIFT — Running on localhost:" + port,
                ContextMenuStrip = menu,
                Visible = true
            };
            _tray.DoubleClick += (s, e) => AppConfig.OpenDashboardInBrowser(port);

            _watchThread = new Thread(SupervisorLoop) { IsBackground = true, Name = "CSGiftSupervisor" };
            _watchThread.Start();
        }

        private void SupervisorLoop()
        {
            string root = AppConfig.InstallRoot();
            int port = AppConfig.Port();
            string nodeDir = Path.Combine(root, "runtime", "node");
            string nodeExe = Path.Combine(nodeDir, "node.exe");
            string appDir = Path.Combine(root, "app");
            string dataDir = Path.Combine(root, "data");
            string sfbotJs = Path.Combine(appDir, "bin", "sfbot.js");

            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(Path.Combine(dataDir, "sheets"));

            int rapidFailures = 0;
            while (!_quitting)
            {
                if (!File.Exists(nodeExe) || !File.Exists(sfbotJs))
                {
                    Thread.Sleep(1500);
                    continue;
                }

                // If another process already bound the port cleanly, wait passively
                if (AppConfig.IsServerReady(port, 700))
                {
                    Thread.Sleep(3000);
                    continue;
                }

                DateTime startedAt = DateTime.UtcNow;
                int exitCode = 0;
                try
                {
                    // Bind 127.0.0.1 loopback by default so Windows Defender Firewall never pops up an admin prompt on user PCs
                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = nodeExe,
                        Arguments = "\"" + sfbotJs + "\" dashboard --port " + port + " --host 127.0.0.1",
                        WorkingDirectory = appDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    psi.EnvironmentVariables["CSGIFT_DATA_DIR"] = dataDir;
                    psi.EnvironmentVariables["CSGIFT_SUPERVISED"] = "1";
                    string curPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                    psi.EnvironmentVariables["PATH"] = nodeDir + ";" + curPath;

                    _nodeProc = Process.Start(psi);
                    if (_nodeProc != null)
                    {
                        _nodeProc.WaitForExit();
                        exitCode = _nodeProc.ExitCode;
                    }
                }
                catch
                {
                    exitCode = -1;
                }
                finally
                {
                    _nodeProc = null;
                }

                if (_quitting) break;

                if (exitCode == AppConfig.RestartExitCode)
                {
                    // Immediate fast respawn after one-click Dashboard update!
                    rapidFailures = 0;
                    Thread.Sleep(250);
                    continue;
                }

                if ((DateTime.UtcNow - startedAt).TotalSeconds > 20)
                    rapidFailures = 0;
                else
                    rapidFailures++;

                if (rapidFailures > 6)
                {
                    Thread.Sleep(8000);
                }
                else
                {
                    Thread.Sleep(1500);
                }
            }
        }

        private void RestartNodeChild()
        {
            try
            {
                Process p = _nodeProc;
                if (p != null && !p.HasExited) p.Kill();
            }
            catch { }
        }

        private void ShutdownCleanly()
        {
            _quitting = true;
            try
            {
                Process p = _nodeProc;
                if (p != null && !p.HasExited) p.Kill();
            }
            catch { }
            _tray.Visible = false;
            _tray.Dispose();
            Application.Exit();
        }
    }

    internal static class InstallerEngine
    {
        public delegate void ProgressCallback(double percent, string stepTitle, string detailText);

        public static void RunFullInstallSync(ProgressCallback report, bool fullSetup)
        {
            string root = AppConfig.InstallRoot();
            int port = AppConfig.Port();
            string runtimeDir = Path.Combine(root, "runtime");
            string nodeDir = Path.Combine(runtimeDir, "node");
            string nodeExe = Path.Combine(nodeDir, "node.exe");
            string appDir = Path.Combine(root, "app");
            string dataDir = Path.Combine(root, "data");
            string installedExe = Path.Combine(root, "CS-GIFT.exe");

            Directory.CreateDirectory(root);
            Directory.CreateDirectory(runtimeDir);
            Directory.CreateDirectory(appDir);
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(Path.Combine(dataDir, "sheets"));

            if (fullSetup)
            {
                // STEP 1: Portable Node.js 22 LTS Runtime
                if (!File.Exists(nodeExe))
                {
                    report(6, "Preparing CS GIFT runtime…", "Downloading portable runtime components…");
                    string tempNodeZip = Path.Combine(Path.GetTempPath(), "csgift-rt-" + Guid.NewGuid().ToString("N") + ".zip");
                    string tempNodeUnpack = Path.Combine(Path.GetTempPath(), "csgift-rt-dir-" + Guid.NewGuid().ToString("N"));
                    try
                    {
                        DownloadFileWithProgress(AppConfig.NodeZipUrl(), tempNodeZip, (doneMb, totalMb, frac) =>
                        {
                            double p = 6 + frac * 28.0;
                            string sub = totalMb > 0
                                ? string.Format("Downloading runtime ({0:0.0} / {1:0.0} MB)…", doneMb, totalMb)
                                : string.Format("Downloading runtime ({0:0.0} MB)…", doneMb);
                            report(p, "Preparing CS GIFT runtime…", sub);
                        });

                        report(36, "Preparing CS GIFT runtime…", "Extracting runtime files…");
                        Directory.CreateDirectory(tempNodeUnpack);
                        ExtractZipFast(tempNodeZip, tempNodeUnpack);

                        string[] subDirs = Directory.GetDirectories(tempNodeUnpack);
                        string innerNode = subDirs.Length > 0 ? subDirs[0] : tempNodeUnpack;
                        StopProcessesInsideFolder(nodeDir);
                        if (Directory.Exists(nodeDir))
                        {
                            try { Directory.Delete(nodeDir, true); } catch { }
                        }
                        CopyDirectoryRecursive(innerNode, nodeDir, null);
                    }
                    finally
                    {
                        TryDeleteFile(tempNodeZip);
                        TryDeleteDir(tempNodeUnpack);
                    }

                    if (!File.Exists(nodeExe))
                        throw new Exception("Runtime installation could not complete. Check disk space and antivirus settings.");
                }
                else
                {
                    report(38, "Preparing CS GIFT runtime…", "Portable runtime ready.");
                }

                // STEP 2: Download Latest CS GIFT Release Archive
                report(42, "Downloading latest CS GIFT release…", "Connecting to CS GIFT release server…");
                string latestSha = FetchLatestCommitShaSafe();
                string tempAppZip = Path.Combine(Path.GetTempPath(), "csgift-app-" + Guid.NewGuid().ToString("N") + ".zip");
                string tempAppUnpack = Path.Combine(Path.GetTempPath(), "csgift-app-dir-" + Guid.NewGuid().ToString("N"));
                try
                {
                    DownloadFileWithProgress(AppConfig.ReleaseArchiveUrl(latestSha), tempAppZip, (doneMb, totalMb, frac) =>
                    {
                        double p = 43 + frac * 18.0;
                        report(p, "Downloading latest CS GIFT release…", string.Format("Downloading application package ({0:0.0} MB)…", doneMb));
                    });

                    report(63, "Downloading latest CS GIFT release…", "Unpacking application files…");
                    Directory.CreateDirectory(tempAppUnpack);
                    ExtractZipFast(tempAppZip, tempAppUnpack);

                    string extractedRoot = tempAppUnpack;
                    foreach (string d in Directory.GetDirectories(tempAppUnpack))
                    {
                        if (File.Exists(Path.Combine(d, "package.json")))
                        {
                            extractedRoot = d;
                            break;
                        }
                    }

                    if (!File.Exists(Path.Combine(extractedRoot, "src", "dashboard.js")))
                        throw new Exception("Downloaded release package was incomplete. Please retry.");

                    string[] allowDirs = new[] { "bin", "src", "flows", "sites", "config" };
                    foreach (string dirName in allowDirs)
                    {
                        string srcD = Path.Combine(extractedRoot, dirName);
                        if (Directory.Exists(srcD))
                            CopyDirectoryRecursive(srcD, Path.Combine(appDir, dirName), new[] { "sheets.json" });
                    }
                    string[] allowFiles = new[] { "package.json", "package-lock.json", ".env.example" };
                    foreach (string fName in allowFiles)
                    {
                        string srcF = Path.Combine(extractedRoot, fName);
                        if (File.Exists(srcF))
                            File.Copy(srcF, Path.Combine(appDir, fName), true);
                    }
                    string exTest = Path.Combine(extractedRoot, "testdata", "creditstrong.example.json");
                    if (File.Exists(exTest))
                    {
                        Directory.CreateDirectory(Path.Combine(appDir, "testdata"));
                        File.Copy(exTest, Path.Combine(appDir, "testdata", "creditstrong.example.json"), true);
                    }

                    string pkgVersion = ReadVersionFromPackageJson(Path.Combine(appDir, "package.json"));
                    string releaseJson = "{\n" +
                        "  \"sha\": \"" + latestSha + "\",\n" +
                        "  \"version\": \"" + pkgVersion + "\",\n" +
                        "  \"updatedAt\": \"" + DateTime.UtcNow.ToString("o") + "\"\n" +
                        "}\n";
                    File.WriteAllText(Path.Combine(appDir, ".csgift-release.json"), releaseJson, new UTF8Encoding(false));
                }
                finally
                {
                    TryDeleteFile(tempAppZip);
                    TryDeleteDir(tempAppUnpack);
                }

                // STEP 3: Install Locked Dependencies & Seed Clean Blank Data Workspace
                report(70, "Installing components…", "Configuring automation modules (this takes ~15–30 seconds)…");
                RunNpmCi(nodeDir, appDir);

                string userEnvPath = Path.Combine(dataDir, ".env");
                if (!File.Exists(userEnvPath))
                {
                    // Start completely blank for secrets — MostLogin Local API URL pre-set to standard http://127.0.0.1:30898
                    string blankEnv = "MOSTLOGIN_URL=http://127.0.0.1:30898\nMOSTLOGIN_API_KEY=\nANTHROPIC_BASE_URL=https://api.fableaiapi.com\nANTHROPIC_AUTH_TOKEN=\nLOKI_PROXY_USER=\nLOKI_PROXY_PASSWORD=\nPROXYSHARE_USER=\nPROXYSHARE_PASSWORD=\nSFBOT_PROXY_PROVIDER=loki\n";
                    File.WriteAllText(userEnvPath, blankEnv, new UTF8Encoding(false));
                }

                // STEP 4: Copy Launcher & Create Desktop + Start Menu Shortcuts
                report(91, "Finalizing setup…", "Creating Desktop shortcut…");
                string currentExe = Application.ExecutablePath;
                if (!string.Equals(Path.GetFullPath(currentExe), Path.GetFullPath(installedExe), StringComparison.OrdinalIgnoreCase))
                {
                    try { File.Copy(currentExe, installedExe, true); } catch { }
                }

                if (!AppConfig.NoShortcuts())
                {
                    string targetExe = File.Exists(installedExe) ? installedExe : currentExe;
                    CreateShortcutSafe(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "CS GIFT.lnk"), targetExe);
                    string startMenuDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    if (!string.IsNullOrEmpty(startMenuDir))
                        CreateShortcutSafe(Path.Combine(startMenuDir, "CS GIFT.lnk"), targetExe);
                }
            }

            // Launch background supervisor & wait for localhost:port
            report(95, "Starting CS GIFT…", "Launching local dashboard server…");
            if (!AppConfig.IsServerReady(port, 600))
            {
                string supExe = File.Exists(installedExe) ? installedExe : Application.ExecutablePath;
                ProcessStartInfo supPsi = new ProcessStartInfo
                {
                    FileName = supExe,
                    Arguments = "--supervisor --root \"" + root + "\" --port " + port,
                    WorkingDirectory = root,
                    UseShellExecute = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(supPsi);

                DateTime waitUntil = DateTime.UtcNow.AddSeconds(22);
                while (DateTime.UtcNow < waitUntil)
                {
                    if (AppConfig.IsServerReady(port, 800)) break;
                    Thread.Sleep(350);
                }
            }

            if (!AppConfig.IsServerReady(port, 1200))
                throw new Exception("CS GIFT installed, but port " + port + " did not respond in time. Try launching CS GIFT from your Desktop.");

            report(100, "CS GIFT is ready!", "Opening dashboard in your browser…");
            AppConfig.OpenDashboardInBrowser(port);
        }

        private static string FetchLatestCommitShaSafe()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(AppConfig.LatestCommitApiUrl());
                req.Method = "GET";
                req.UserAgent = "CS-GIFT-Setup/1.0";
                req.Accept = "application/vnd.github+json";
                req.Headers["Cache-Control"] = "no-cache";
                req.Headers["Pragma"] = "no-cache";
                req.Timeout = 12000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string json = sr.ReadToEnd();
                    Match m = Regex.Match(json, "\"sha\"\\s*:\\s*\"([0-9a-fA-F]{40})\"");
                    if (m.Success) return m.Groups[1].Value.ToLowerInvariant();
                }
            }
            catch { }
            return "";
        }

        private static string ReadVersionFromPackageJson(string pkgPath)
        {
            try
            {
                if (!File.Exists(pkgPath)) return "1.0.0";
                string json = File.ReadAllText(pkgPath, Encoding.UTF8);
                Match m = Regex.Match(json, "\"version\"\\s*:\\s*\"([^\"]+)\"");
                if (m.Success) return m.Groups[1].Value;
            }
            catch { }
            return "1.0.0";
        }

        private static void DownloadFileWithProgress(string url, string destPath, Action<double, double, double> onProgress)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.UserAgent = "CS-GIFT-Setup/1.0";
                req.Timeout = 30000;
                req.ReadWriteTimeout = 60000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (Stream net = resp.GetResponseStream())
                using (FileStream fs = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    long total = resp.ContentLength;
                    byte[] buf = new byte[65536];
                    long readTotal = 0;
                    int n;
                    DateTime lastTick = DateTime.MinValue;
                    while ((n = net.Read(buf, 0, buf.Length)) > 0)
                    {
                        fs.Write(buf, 0, n);
                        readTotal += n;
                        if ((DateTime.UtcNow - lastTick).TotalMilliseconds >= 80)
                        {
                            lastTick = DateTime.UtcNow;
                            double doneMb = readTotal / (1024.0 * 1024.0);
                            double totalMb = total > 0 ? total / (1024.0 * 1024.0) : 0;
                            double frac = total > 0 ? Math.Min(1.0, (double)readTotal / total) : Math.Min(0.95, doneMb / 25.0);
                            if (onProgress != null) onProgress(doneMb, totalMb, frac);
                        }
                    }
                }
            }
            catch
            {
                throw new Exception("Could not connect to the CS GIFT release server. Please check your internet connection and click Retry.");
            }
        }

        private static void ExtractZipFast(string zipPath, string destDir)
        {
            // Try fast built-in Windows 10/11 tar.exe first, fall back to .NET ZipFile
            try
            {
                string tarExe = Path.Combine(Environment.SystemDirectory, "tar.exe");
                if (File.Exists(tarExe))
                {
                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = tarExe,
                        Arguments = "-xf \"" + zipPath + "\" -C \"" + destDir + "\"",
                        UseShellExecute = false,
                        CreateNoWindow = true
                    };
                    using (Process p = Process.Start(psi))
                    {
                        p.WaitForExit();
                        if (p.ExitCode == 0 && Directory.GetFileSystemEntries(destDir).Length > 0)
                            return;
                    }
                }
            }
            catch { }

            ZipFile.ExtractToDirectory(zipPath, destDir);
        }

        private static void RunNpmCi(string nodeDir, string appDir)
        {
            string nodeExe = Path.Combine(nodeDir, "node.exe");
            string npmCliJs = Path.Combine(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
            if (!File.Exists(npmCliJs))
                throw new Exception("Portable npm module is missing from runtime directory.");

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + npmCliJs + "\" ci --omit=dev --no-audit --no-fund",
                WorkingDirectory = appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardError = true,
                RedirectStandardOutput = true
            };
            string curPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            psi.EnvironmentVariables["PATH"] = nodeDir + ";" + curPath;
            // Skip downloading Playwright's 300MB bundled browsers because CS GIFT connects via CDP to ixBrowser / MostLogin
            psi.EnvironmentVariables["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1";

            using (Process p = Process.Start(psi))
            {
                p.StandardOutput.ReadToEndAsync();
                string err = p.StandardError.ReadToEnd();
                p.WaitForExit();
                if (p.ExitCode != 0)
                    throw new Exception("Failed to install required packages. Please check your internet connection and click Retry.");
            }
        }

        private static void CopyDirectoryRecursive(string sourceDir, string targetDir, string[] skipFileNames)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string name = Path.GetFileName(file);
                if (skipFileNames != null && Array.Exists(skipFileNames, s => string.Equals(s, name, StringComparison.OrdinalIgnoreCase)))
                    continue;
                File.Copy(file, Path.Combine(targetDir, name), true);
            }
            foreach (string subDir in Directory.GetDirectories(sourceDir))
            {
                string name = Path.GetFileName(subDir);
                CopyDirectoryRecursive(subDir, Path.Combine(targetDir, name), skipFileNames);
            }
        }

        private static void CreateShortcutSafe(string lnkPath, string targetExe)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                object shell = Activator.CreateInstance(shellType);
                object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetExe });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { Path.GetDirectoryName(targetExe) });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Launch CS GIFT Dashboard" });
                scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { targetExe + ",0" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            catch { }
        }

        private static void StopProcessesInsideFolder(string folderPath)
        {
            try
            {
                string fullFolder = Path.GetFullPath(folderPath).TrimEnd('\\') + "\\";
                int selfId = Process.GetCurrentProcess().Id;
                foreach (Process p in Process.GetProcessesByName("node"))
                {
                    try
                    {
                        if (p.Id == selfId) continue;
                        string exe = p.MainModule != null ? p.MainModule.FileName : "";
                        if (!string.IsNullOrEmpty(exe) && exe.StartsWith(fullFolder, StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(3000);
                        }
                    }
                    catch { }
                }
            }
            catch { }
        }

        private static void TryDeleteFile(string p)
        {
            try { if (File.Exists(p)) File.Delete(p); } catch { }
        }

        private static void TryDeleteDir(string p)
        {
            try { if (Directory.Exists(p)) Directory.Delete(p, true); } catch { }
        }
    }

    internal sealed class InstallerForm : Form
    {
        private readonly bool _fullSetup;
        private readonly System.Windows.Forms.Timer _animTimer;
        private double _targetPct;
        private double _displayPct;
        private float _spinAngle;
        private float _shimmerOffset;
        private string _stepTitle;
        private string _detailText;
        private bool _hasError;
        private bool _isRunning;
        private Rectangle _closeBtnRect;
        private Rectangle _minBtnRect;
        private Rectangle _retryBtnRect;
        private bool _hoverClose;
        private bool _hoverMin;
        private bool _hoverRetry;

        public InstallerForm(bool fullSetup)
        {
            _fullSetup = fullSetup;
            _stepTitle = fullSetup ? "Initializing CS GIFT Setup…" : "Starting CS GIFT…";
            _detailText = fullSetup ? "Preparing automated installation…" : "Connecting to local workspace…";
            _targetPct = fullSetup ? 3 : 35;
            _displayPct = 0;

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(510, 276);
            BackColor = Color.FromArgb(248, 243, 232);
            DoubleBuffered = true;
            Text = "CS GIFT";

            try
            {
                Icon ico = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ico != null) Icon = ico;
            }
            catch { }

            Region = Region.FromHrgn(NativeMethods.CreateRoundRectRgn(0, 0, Width + 1, Height + 1, 22, 22));

            _closeBtnRect = new Rectangle(Width - 40, 14, 26, 26);
            _minBtnRect = new Rectangle(Width - 70, 14, 26, 26);
            _retryBtnRect = new Rectangle(Width - 134, Height - 52, 102, 34);

            _animTimer = new System.Windows.Forms.Timer { Interval = 16 };
            _animTimer.Tick += OnAnimTick;
            _animTimer.Start();

            Shown += (s, e) => StartWorker();
        }

        protected override CreateParams CreateParams
        {
            get
            {
                const int CS_DROPSHADOW = 0x00020000;
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= CS_DROPSHADOW;
                return cp;
            }
        }

        private void StartWorker()
        {
            if (_isRunning) return;
            _isRunning = true;
            _hasError = false;
            if (_displayPct > 92) _displayPct = 5;

            Task.Run(() =>
            {
                try
                {
                    InstallerEngine.RunFullInstallSync((pct, step, sub) =>
                    {
                        BeginInvoke((Action)(() =>
                        {
                            _targetPct = Math.Max(_targetPct, pct);
                            _stepTitle = step;
                            _detailText = sub;
                        }));
                    }, _fullSetup);

                    BeginInvoke((Action)(async () =>
                    {
                        _targetPct = 100;
                        _isRunning = false;
                        await Task.Delay(_fullSetup ? 850 : 350);
                        Close();
                    }));
                }
                catch (Exception ex)
                {
                    BeginInvoke((Action)(() =>
                    {
                        _isRunning = false;
                        _hasError = true;
                        _stepTitle = "Setup paused";
                        _detailText = ex.Message;
                        Invalidate();
                    }));
                }
            });
        }

        private void OnAnimTick(object sender, EventArgs e)
        {
            // Smooth spring interpolation + subtle creep during long npm step so bar always feels alive
            if (_isRunning && !_hasError && _targetPct >= 70 && _targetPct < 89)
            {
                _targetPct = Math.Min(89.2, _targetPct + 0.025);
            }
            double diff = _targetPct - _displayPct;
            if (Math.Abs(diff) > 0.05)
                _displayPct += diff * 0.14;
            else
                _displayPct = _targetPct;

            _spinAngle = (_spinAngle + 5.2f) % 360f;
            _shimmerOffset = (_shimmerOffset + 0.022f) % 1.4f;
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;
            if (_closeBtnRect.Contains(e.Location))
            {
                if (!_isRunning || _hasError) Close();
                return;
            }
            if (_minBtnRect.Contains(e.Location))
            {
                WindowState = FormWindowState.Minimized;
                return;
            }
            if (_hasError && _retryBtnRect.Contains(e.Location))
            {
                _targetPct = 5;
                _displayPct = 2;
                StartWorker();
                return;
            }
            if (e.Y < 74)
            {
                NativeMethods.ReleaseCapture();
                NativeMethods.SendMessage(Handle, 0xA1, 0x2, 0);
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            bool hc = _closeBtnRect.Contains(e.Location);
            bool hm = _minBtnRect.Contains(e.Location);
            bool hr = _hasError && _retryBtnRect.Contains(e.Location);
            if (hc != _hoverClose || hm != _hoverMin || hr != _hoverRetry)
            {
                _hoverClose = hc;
                _hoverMin = hm;
                _hoverRetry = hr;
                Cursor = (hc || hm || hr) ? Cursors.Hand : Cursors.Default;
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            // Warm book-page vellum card background + double inner rule
            using (LinearGradientBrush bg = new LinearGradientBrush(ClientRectangle,
                Color.FromArgb(252, 249, 242), Color.FromArgb(242, 234, 217), 90f))
            {
                g.FillRectangle(bg, ClientRectangle);
            }

            using (Pen outerPen = new Pen(Color.FromArgb(196, 181, 155), 1.5f))
            using (GraphicsPath outerPath = RoundedRect(new RectangleF(1f, 1f, Width - 3f, Height - 3f), 20f))
            {
                g.DrawPath(outerPen, outerPath);
            }
            using (Pen innerPen = new Pen(Color.FromArgb(90, 205, 190, 165), 1f))
            using (GraphicsPath innerPath = RoundedRect(new RectangleF(6f, 6f, Width - 13f, Height - 13f), 16f))
            {
                g.DrawPath(innerPen, innerPath);
            }

            // Minimize & Close window controls
            DrawWindowButton(g, _minBtnRect, _hoverMin, false);
            DrawWindowButton(g, _closeBtnRect, _hoverClose, true);

            // CS GIFT Emblem Logo (32, 28, 52x52)
            DrawBrandLogo(g, new RectangleF(32, 28, 50, 50));

            // Brand wordmark & subtitle
            using (Font brandFont = new Font("Georgia", 17.5f, FontStyle.Bold))
            using (Brush inkBrush = new SolidBrush(Color.FromArgb(29, 25, 21)))
            using (Brush forestBrush = new SolidBrush(Color.FromArgb(29, 91, 67)))
            {
                g.DrawString("CS", brandFont, inkBrush, 94f, 29f);
                g.DrawString("GIFT", brandFont, forestBrush, 134f, 29f);
            }
            using (Font subFont = new Font("Segoe UI", 8.8f, FontStyle.Regular))
            using (Brush mutedBrush = new SolidBrush(Color.FromArgb(118, 106, 89)))
            {
                g.DrawString(_fullSetup ? "Automated Desktop Setup" : "Desktop Workspace Launcher", subFont, mutedBrush, 96f, 59f);
            }

            // Divider rule
            using (Pen rulePen = new Pen(Color.FromArgb(221, 210, 190), 1f))
            {
                g.DrawLine(rulePen, 32, 94, Width - 32, 94);
            }

            // Spinning orbital status ring or check/error badge + Step Title
            RectangleF ringRect = new RectangleF(34, 116, 20, 20);
            if (_hasError)
            {
                using (Brush errBg = new SolidBrush(Color.FromArgb(35, 153, 38, 40)))
                using (Pen errPen = new Pen(Color.FromArgb(153, 38, 40), 2f))
                {
                    g.FillEllipse(errBg, ringRect);
                    g.DrawEllipse(errPen, ringRect);
                    g.DrawLine(errPen, ringRect.X + 6, ringRect.Y + 6, ringRect.Right - 6, ringRect.Bottom - 6);
                    g.DrawLine(errPen, ringRect.Right - 6, ringRect.Y + 6, ringRect.X + 6, ringRect.Bottom - 6);
                }
            }
            else if (_displayPct >= 99.4)
            {
                using (Brush okBg = new SolidBrush(Color.FromArgb(29, 91, 67)))
                using (Pen okPen = new Pen(Color.FromArgb(252, 249, 242), 2.2f))
                {
                    g.FillEllipse(okBg, ringRect);
                    g.DrawLines(okPen, new[]
                    {
                        new PointF(ringRect.X + 5.5f, ringRect.Y + 10.5f),
                        new PointF(ringRect.X + 9f, ringRect.Y + 14f),
                        new PointF(ringRect.X + 15f, ringRect.Y + 6.8f)
                    });
                }
            }
            else
            {
                using (Pen trackRing = new Pen(Color.FromArgb(218, 207, 188), 2.4f))
                using (Pen activeArc = new Pen(Color.FromArgb(29, 91, 67), 2.5f))
                {
                    activeArc.StartCap = LineCap.Round;
                    activeArc.EndCap = LineCap.Round;
                    g.DrawEllipse(trackRing, ringRect);
                    g.DrawArc(activeArc, ringRect, _spinAngle, 250f);
                }
            }

            using (Font stepFont = new Font("Segoe UI Semibold", 11f, FontStyle.Bold))
            using (Brush stepBrush = new SolidBrush(_hasError ? Color.FromArgb(153, 38, 40) : Color.FromArgb(29, 25, 21)))
            {
                g.DrawString(_stepTitle, stepFont, stepBrush, 62f, 115f);
            }

            // Percentage readout on right
            if (!_hasError)
            {
                string pctStr = string.Format("{0:0}%", Math.Min(100, Math.Max(0, _displayPct)));
                using (Font pctFont = new Font("Consolas", 10.5f, FontStyle.Bold))
                using (Brush pctBrush = new SolidBrush(Color.FromArgb(29, 91, 67)))
                {
                    SizeF sz = g.MeasureString(pctStr, pctFont);
                    g.DrawString(pctStr, pctFont, pctBrush, Width - 32 - sz.Width, 117f);
                }
            }

            // Progress bar track & animated shimmer fill
            RectangleF barTrack = new RectangleF(32, 152, Width - 64, 13);
            using (GraphicsPath trackPath = RoundedRect(barTrack, 6.5f))
            using (SolidBrush trackBrush = new SolidBrush(Color.FromArgb(228, 219, 202)))
            using (Pen trackBorder = new Pen(Color.FromArgb(207, 195, 174), 1f))
            {
                g.FillPath(trackBrush, trackPath);
                g.DrawPath(trackBorder, trackPath);
            }

            float fillRatio = (float)Math.Max(0.03, Math.Min(1.0, _displayPct / 100.0));
            RectangleF barFill = new RectangleF(barTrack.X, barTrack.Y, barTrack.Width * fillRatio, barTrack.Height);
            using (GraphicsPath fillPath = RoundedRect(barFill, 6.5f))
            {
                Color c1 = _hasError ? Color.FromArgb(168, 52, 54) : Color.FromArgb(29, 91, 67);
                Color c2 = _hasError ? Color.FromArgb(140, 34, 36) : Color.FromArgb(41, 122, 90);
                using (LinearGradientBrush fillBrush = new LinearGradientBrush(barTrack, c1, c2, 0f))
                {
                    g.FillPath(fillBrush, fillPath);
                }

                // Moving highlight shimmer across progress bar
                if (!_hasError && _isRunning)
                {
                    Region oldClip = g.Clip;
                    g.SetClip(fillPath);
                    float sx = barTrack.X + (_shimmerOffset - 0.2f) * barTrack.Width;
                    RectangleF shimRect = new RectangleF(sx, barTrack.Y - 2, 90f, barTrack.Height + 4);
                    using (LinearGradientBrush shim = new LinearGradientBrush(shimRect,
                        Color.FromArgb(0, 255, 250, 235),
                        Color.FromArgb(78, 255, 245, 215), 0f))
                    {
                        ColorBlend cb = new ColorBlend
                        {
                            Colors = new[]
                            {
                                Color.FromArgb(0, 255, 250, 235),
                                Color.FromArgb(88, 255, 246, 216),
                                Color.FromArgb(0, 255, 250, 235)
                            },
                            Positions = new[] { 0f, 0.5f, 1f }
                        };
                        shim.InterpolationColors = cb;
                        g.FillRectangle(shim, shimRect);
                    }
                    g.Clip = oldClip;
                }
            }

            // Detail text (wraps cleanly up to 2 lines)
            RectangleF detailRect = new RectangleF(32, 178, _hasError ? Width - 180 : Width - 64, 58);
            using (Font detFont = new Font("Segoe UI", 9.1f, FontStyle.Regular))
            using (Brush detBrush = new SolidBrush(_hasError ? Color.FromArgb(128, 38, 40) : Color.FromArgb(95, 84, 70)))
            {
                g.DrawString(_detailText, detFont, detBrush, detailRect);
            }

            // Retry button if offline/error
            if (_hasError)
            {
                using (GraphicsPath rPath = RoundedRect(_retryBtnRect, 8f))
                using (SolidBrush rBg = new SolidBrush(_hoverRetry ? Color.FromArgb(22, 73, 54) : Color.FromArgb(29, 91, 67)))
                using (Font rFont = new Font("Segoe UI Semibold", 9.3f, FontStyle.Bold))
                using (SolidBrush rFg = new SolidBrush(Color.FromArgb(252, 249, 242)))
                {
                    g.FillPath(rBg, rPath);
                    StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
                    g.DrawString("Retry Setup", rFont, rFg, _retryBtnRect, sf);
                }
            }
            else
            {
                using (Font footFont = new Font("Segoe UI", 7.9f, FontStyle.Italic))
                using (Brush footBrush = new SolidBrush(Color.FromArgb(145, 132, 112)))
                {
                    g.DrawString("Please keep this window open until CS GIFT launches.", footFont, footBrush, 32f, Height - 32f);
                }
            }
        }

        private static void DrawWindowButton(Graphics g, Rectangle r, bool hover, bool isClose)
        {
            if (hover)
            {
                using (GraphicsPath bp = RoundedRect(r, 6f))
                using (SolidBrush b = new SolidBrush(isClose ? Color.FromArgb(30, 153, 38, 40) : Color.FromArgb(22, 29, 25, 21)))
                {
                    g.FillPath(b, bp);
                }
            }
            Color stroke = (hover && isClose) ? Color.FromArgb(153, 38, 40) : Color.FromArgb(115, 102, 85);
            using (Pen p = new Pen(stroke, 1.7f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
            {
                if (isClose)
                {
                    g.DrawLine(p, r.X + 8, r.Y + 8, r.Right - 8, r.Bottom - 8);
                    g.DrawLine(p, r.Right - 8, r.Y + 8, r.X + 8, r.Bottom - 8);
                }
                else
                {
                    g.DrawLine(p, r.X + 8, r.Y + 15, r.Right - 8, r.Y + 15);
                }
            }
        }

        public static void DrawBrandLogo(Graphics g, RectangleF box)
        {
            float scale = box.Width / 40f;
            GraphicsState st = g.Save();
            g.TranslateTransform(box.X, box.Y);
            g.ScaleTransform(scale, scale);

            using (GraphicsPath outer = RoundedRect(new RectangleF(1.5f, 1.5f, 37f, 37f), 10.5f))
            using (SolidBrush forest = new SolidBrush(Color.FromArgb(29, 91, 67)))
            {
                g.FillPath(forest, outer);
            }
            using (GraphicsPath inner = RoundedRect(new RectangleF(4.2f, 4.2f, 31.6f, 31.6f), 8f))
            using (Pen goldBorder = new Pen(Color.FromArgb(185, 229, 193, 133), 1.2f))
            {
                g.DrawPath(goldBorder, inner);
            }

            // Gift lid & box
            using (GraphicsPath lid = RoundedRect(new RectangleF(9.5f, 15.8f, 21f, 4.6f), 1.2f))
            using (SolidBrush darkForest = new SolidBrush(Color.FromArgb(22, 70, 51)))
            using (Pen creamPen = new Pen(Color.FromArgb(252, 249, 242), 1.95f) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round })
            {
                g.FillPath(darkForest, lid);
                g.DrawPath(creamPen, lid);
                g.DrawLines(creamPen, new[]
                {
                    new PointF(11.5f, 20.4f),
                    new PointF(11.5f, 30.8f),
                    new PointF(28.5f, 30.8f),
                    new PointF(28.5f, 20.4f)
                });
            }

            // Gold vertical ribbon & bow loops
            using (Pen goldPen = new Pen(Color.FromArgb(229, 193, 133), 2f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
            {
                g.DrawLine(goldPen, 20f, 15.8f, 20f, 30.8f);
                g.DrawBezier(goldPen, new PointF(20f, 15.8f), new PointF(12.2f, 15.8f), new PointF(12.2f, 9.5f), new PointF(17.5f, 11.2f));
                g.DrawLine(goldPen, 17.5f, 11.2f, 20f, 15.8f);
                g.DrawBezier(goldPen, new PointF(20f, 15.8f), new PointF(27.8f, 15.8f), new PointF(27.8f, 9.5f), new PointF(22.5f, 11.2f));
                g.DrawLine(goldPen, 22.5f, 11.2f, 20f, 15.8f);
            }

            g.Restore(st);
        }

        private static GraphicsPath RoundedRect(RectangleF bounds, float radius)
        {
            float d = radius * 2f;
            GraphicsPath path = new GraphicsPath();
            if (radius <= 0.5f || bounds.Width < 2f || bounds.Height < 2f)
            {
                path.AddRectangle(bounds);
                return path;
            }
            d = Math.Min(d, Math.Min(bounds.Width, bounds.Height));
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}

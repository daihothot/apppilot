/** AppPilot-owned physical reset, compiled transiently by Pipeline outside Assets. */
export const EDITOR_CLEAR_DATA_SCRIPT = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEngine;

public static class AppPilotEditorClearData
{
    public static object Execute()
    {
        if (EditorApplication.isPlayingOrWillChangePlaymode)
            throw new InvalidOperationException("Stop Play Mode before clearing app data.");
        var support = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Personal), "Library", "Application Support");
        var files = new List<string>();
        var directories = new List<string> { Application.persistentDataPath, Application.temporaryCachePath };
        var firebase = Type.GetType("Firebase.FirebaseApp, Firebase.App");
        if (firebase != null)
        {
            var defaultName = (string)firebase.GetProperty("DefaultName").GetValue(null);
            var app = firebase.GetMethod("GetInstance", new[] { typeof(string) }).Invoke(null, new object[] { defaultName });
            var owned = app == null;
            if (owned) app = firebase.GetProperty("DefaultInstance").GetValue(null);
            try
            {
                var options = firebase.GetProperty("Options").GetValue(app);
                var package = (string)options.GetType().GetProperty("PackageName", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic).GetValue(options);
                var appId = (string)options.GetType().GetProperty("AppId").GetValue(options);
                var name = (string)firebase.GetProperty("Name").GetValue(app);
                if (string.IsNullOrEmpty(package) || package.IndexOfAny(new[] { '/', '\\' }) >= 0 || package == "." || package == "..")
                    throw new InvalidOperationException("Firebase app package is unavailable; app data ownership cannot be determined.");
                var authType = Type.GetType("Firebase.Auth.FirebaseAuth, Firebase.Auth");
                if (authType != null)
                {
                    // The public auth API clears this app's Keychain credentials, without touching other apps.
                    var auth = authType.GetMethod("GetAuth", new[] { firebase }).Invoke(null, new[] { app });
                    authType.GetMethod("SignOut").Invoke(auth, null);
                }
                directories.Add(Path.Combine(support, package, name));
                var heartbeatId = package + "." + name;
                files.Add(Path.Combine(support, "firebase-heartbeat", "heartbeats-" + Regex.Replace(heartbeatId, @"[/\\?%*:|""<>.,;=]", "")));
                if (Application.platform == RuntimePlatform.OSXEditor && !string.IsNullOrEmpty(appId))
                {
                    var installationKey = appId + name;
                    string Quote(string value) => "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
                    using (var process = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                    {
                        FileName = "/usr/bin/security", UseShellExecute = false, RedirectStandardError = true, RedirectStandardOutput = true,
                        Arguments = "delete-generic-password -s " + Quote("com.firebase.FIRInstallations.installations." + appId) + " -a " + Quote(installationKey)
                    }))
                    {
                        var error = process.StandardError.ReadToEnd(); process.WaitForExit();
                        if (process.ExitCode != 0 && process.ExitCode != 44) throw new IOException("Firebase installation reset failed: " + error);
                    }
                    ClearInstallationPreference(installationKey);
                }
            }
            finally { if (owned) ((IDisposable)app).Dispose(); }
        }
        ClearPaths(directories, files, () => { PlayerPrefs.DeleteAll(); PlayerPrefs.Save(); });
        return new Dictionary<string, object> { ["cleared"] = true };
    }

    internal static void ClearPaths(IEnumerable<string> directories, IEnumerable<string> files, Action clearPreferences)
    {
        foreach (var directory in directories) if (Directory.Exists(directory)) Directory.Delete(directory, true);
        foreach (var file in files) if (File.Exists(file)) File.Delete(file);
        clearPreferences();
    }

    static void ClearInstallationPreference(string appKey)
    {
        var key = CFStringCreateWithCString(IntPtr.Zero, appKey, 0x08000100);
        var domain = CFStringCreateWithCString(IntPtr.Zero, "com.firebase.FIRInstallations", 0x08000100);
        try
        {
            CFPreferencesSetAppValue(key, IntPtr.Zero, domain);
            if (!CFPreferencesAppSynchronize(domain)) throw new IOException("Firebase installation preferences could not be saved.");
        }
        finally { CFRelease(key); CFRelease(domain); }
    }
    const string CoreFoundation = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
    [DllImport(CoreFoundation)] static extern IntPtr CFStringCreateWithCString(IntPtr allocator, string value, uint encoding);
    [DllImport(CoreFoundation)] static extern void CFPreferencesSetAppValue(IntPtr key, IntPtr value, IntPtr app);
    [DllImport(CoreFoundation)] [return: MarshalAs(UnmanagedType.I1)] static extern bool CFPreferencesAppSynchronize(IntPtr app);
    [DllImport(CoreFoundation)] static extern void CFRelease(IntPtr value);
}
`;

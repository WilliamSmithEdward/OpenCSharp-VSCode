using System.Threading;
using System.Threading.Tasks;

namespace System.IO;

/// <summary>Provides a generic view of a sequence of bytes.</summary>
public abstract class Stream : System.IDisposable, System.IAsyncDisposable
{
    public virtual long Length { get; }
    public virtual long Position { get; set; }
    public abstract int Read(byte[] buffer, int offset, int count);
    public abstract void Write(byte[] buffer, int offset, int count);
    public virtual Task CopyToAsync(Stream destination, CancellationToken cancellationToken = default) => Task.CompletedTask;
    public virtual void Flush() { }
    public void Dispose() { }
    public virtual ValueTask DisposeAsync() => default;
}

public class MemoryStream : Stream
{
    public MemoryStream() { }
    public MemoryStream(byte[] buffer) { }
    public override int Read(byte[] buffer, int offset, int count) => 0;
    public override void Write(byte[] buffer, int offset, int count) { }
    public virtual byte[] ToArray() => System.Array.Empty<byte>();
}

public class FileStream : Stream
{
    public string Name { get; }
    public override int Read(byte[] buffer, int offset, int count) => 0;
    public override void Write(byte[] buffer, int offset, int count) { }
}

public class StreamReader : System.IDisposable
{
    public StreamReader(Stream stream) { }
    public StreamReader(string path) { }
    public string? ReadLine() => null;
    public string ReadToEnd() => "";
    public Task<string> ReadToEndAsync(CancellationToken cancellationToken = default) => default!;
    public void Dispose() { }
}

public class StreamWriter : System.IDisposable
{
    public StreamWriter(Stream stream) { }
    public StreamWriter(string path) { }
    public void Write(string? value) { }
    public void WriteLine(string? value = null) { }
    public Task WriteLineAsync(string? value = null) => Task.CompletedTask;
    public void Flush() { }
    public void Dispose() { }
}

/// <summary>Provides static methods for the creation, copying, deletion, moving, and opening of a single file.</summary>
public static class File
{
    public static bool Exists(string? path) => false;
    public static string ReadAllText(string path) => "";
    public static Task<string> ReadAllTextAsync(string path, CancellationToken cancellationToken = default) => default!;
    public static string[] ReadAllLines(string path) => System.Array.Empty<string>();
    public static byte[] ReadAllBytes(string path) => System.Array.Empty<byte>();
    public static Task<byte[]> ReadAllBytesAsync(string path, CancellationToken cancellationToken = default) => default!;
    public static void WriteAllText(string path, string? contents) { }
    public static Task WriteAllTextAsync(string path, string? contents, CancellationToken cancellationToken = default) => Task.CompletedTask;
    public static void WriteAllBytes(string path, byte[] bytes) { }
    public static FileStream OpenRead(string path) => default!;
    public static FileStream OpenWrite(string path) => default!;
    public static void Copy(string sourceFileName, string destFileName, bool overwrite = false) { }
    public static void Move(string sourceFileName, string destFileName, bool overwrite = false) { }
    public static void Delete(string path) { }
}

/// <summary>Performs operations on String instances that contain file or directory path information.</summary>
public static class Path
{
    public static string Combine(params string[] paths) => "";
    public static string Join(string? path1, string? path2) => "";
    public static string GetFullPath(string path) => "";
    public static string GetFileName(string? path) => "";
    public static string GetFileNameWithoutExtension(string? path) => "";
    public static string GetExtension(string? path) => "";
    public static string? GetDirectoryName(string? path) => null;
    public static string ChangeExtension(string? path, string? extension) => "";
}

/// <summary>Exposes static methods for creating, moving, and enumerating through directories and subdirectories.</summary>
public static class Directory
{
    public static bool Exists(string? path) => false;
    public static string[] GetFiles(string path, string searchPattern = "*") => System.Array.Empty<string>();
    public static string[] GetDirectories(string path, string searchPattern = "*") => System.Array.Empty<string>();
    public static System.Collections.Generic.IEnumerable<string> EnumerateFiles(string path, string searchPattern = "*") => System.Array.Empty<string>();
    public static void CreateDirectory(string path) { }
    public static void Delete(string path, bool recursive = false) { }
}

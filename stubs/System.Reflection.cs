namespace System.Reflection
{
    /// <summary>Represents an assembly, which is a reusable, versionable, and self-describing building block of a .NET application.</summary>
    public abstract class Assembly
    {
        public static Assembly GetExecutingAssembly() => default!;
        public static Assembly GetEntryAssembly() => default!;
        public string? FullName { get; }
        public string Location { get; }
        public System.Type[] GetTypes() => System.Array.Empty<System.Type>();
    }

    public abstract class MemberInfo
    {
        public abstract string Name { get; }
        public abstract System.Type? DeclaringType { get; }
    }

    public abstract class MethodInfo : MemberInfo
    {
        public virtual System.Type ReturnType { get; }
        public object? Invoke(object? obj, object?[]? parameters) => null;
    }

    public abstract class PropertyInfo : MemberInfo
    {
        public abstract System.Type PropertyType { get; }
        public object? GetValue(object? obj) => null;
        public void SetValue(object? obj, object? value) { }
    }

    public abstract class FieldInfo : MemberInfo
    {
        public abstract System.Type FieldType { get; }
        public object? GetValue(object? obj) => null;
    }
}

namespace System.Globalization
{
    /// <summary>Provides information about a specific culture.</summary>
    public class CultureInfo
    {
        public static CultureInfo InvariantCulture { get; }
        public static CultureInfo CurrentCulture { get; set; }
        public static CultureInfo CurrentUICulture { get; set; }
        public string Name { get; }
        public CultureInfo(string name) { }
    }
}

namespace System.Security.Cryptography
{
    /// <summary>Computes the SHA256 hash for the input data.</summary>
    public abstract class SHA256 : System.IDisposable
    {
        public static byte[] HashData(byte[] source) => System.Array.Empty<byte>();
        public static SHA256 Create() => default!;
        public void Dispose() { }
    }

    /// <summary>Represents the abstract class from which all implementations of cryptographic random number generators derive.</summary>
    public abstract class RandomNumberGenerator : System.IDisposable
    {
        public static int GetInt32(int toExclusive) => 0;
        public static byte[] GetBytes(int count) => System.Array.Empty<byte>();
        public void Dispose() { }
    }
}

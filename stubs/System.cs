namespace System;

/// <summary>Supports all classes in the .NET class hierarchy and provides low-level services to derived classes.</summary>
public class Object
{
    /// <summary>Determines whether the specified object is equal to the current object.</summary>
    public virtual bool Equals(object? obj) => false;
    /// <summary>Serves as the default hash function.</summary>
    public virtual int GetHashCode() => 0;
    /// <summary>Gets the Type of the current instance.</summary>
    public Type GetType() => default!;
    /// <summary>Returns a string that represents the current object.</summary>
    public virtual string? ToString() => "";
    /// <summary>Determines whether the specified Object instances are the same instance.</summary>
    public static bool ReferenceEquals(object? objA, object? objB) => false;
}

/// <summary>Represents text as a sequence of UTF-16 code units.</summary>
public sealed class String : IComparable<string>, IEquatable<string>
{
    /// <summary>Represents the empty string.</summary>
    public static readonly string Empty = "";
    /// <summary>Gets the number of characters in the current String object.</summary>
    public int Length { get; }
    /// <summary>Returns a value indicating whether a specified substring occurs within this string.</summary>
    public bool Contains(string value) => false;
    /// <summary>Determines whether the beginning of this string instance matches the specified string.</summary>
    public bool StartsWith(string value) => false;
    /// <summary>Determines whether the end of this string instance matches the specified string.</summary>
    public bool EndsWith(string value) => false;
    /// <summary>Reports the zero-based index of the first occurrence of the specified string in this instance.</summary>
    public int IndexOf(string value) => -1;
    /// <summary>Returns a new string in which all occurrences of a specified string in the current instance are replaced with another specified string.</summary>
    public string Replace(string oldValue, string? newValue) => "";
    /// <summary>Splits a string into substrings based on specified delimiting characters.</summary>
    public string[] Split(char separator) => Array.Empty<string>();
    /// <summary>Retrieves a substring from this instance.</summary>
    public string Substring(int startIndex, int length = 0) => "";
    /// <summary>Returns a copy of this string converted to lowercase.</summary>
    public string ToLower() => "";
    /// <summary>Returns a copy of this string converted to lowercase, using the casing rules of the invariant culture.</summary>
    public string ToLowerInvariant() => "";
    /// <summary>Returns a copy of this string converted to uppercase.</summary>
    public string ToUpper() => "";
    /// <summary>Returns a copy of this string converted to uppercase, using the casing rules of the invariant culture.</summary>
    public string ToUpperInvariant() => "";
    /// <summary>Removes all leading and trailing white-space characters from the current string.</summary>
    public string Trim() => "";
    /// <summary>Indicates whether the specified string is null or an empty string.</summary>
    public static bool IsNullOrEmpty(string? value) => false;
    /// <summary>Indicates whether a specified string is null, empty, or consists only of white-space characters.</summary>
    public static bool IsNullOrWhiteSpace(string? value) => false;
    /// <summary>Concatenates the elements of a specified array or the members of a collection, using the specified separator.</summary>
    public static string Join(string? separator, params object?[] values) => "";
    /// <summary>Replaces one or more format items in a string with the string representation of a specified object.</summary>
    public static string Format(string format, params object?[] args) => "";
    public int CompareTo(string? other) => 0;
    public bool Equals(string? other) => false;
}

/// <summary>Represents the standard input, output, and error streams for console applications.</summary>
public static class Console
{
    /// <summary>Writes the specified string value, followed by the current line terminator, to the standard output stream.</summary>
    /// <param name="value">The value to write.</param>
    public static void WriteLine(object? value = null) { }
    /// <summary>Writes the text representation of the specified value to the standard output stream.</summary>
    public static void Write(object? value) { }
    /// <summary>Reads the next line of characters from the standard input stream.</summary>
    public static string? ReadLine() => null;
}

/// <summary>Represents a 32-bit signed integer.</summary>
public struct Int32 : IComparable<int>, IEquatable<int>
{
    public const int MaxValue = 2147483647;
    public const int MinValue = -2147483648;
    public static int Parse(string s) => 0;
    public static bool TryParse(string? s, out int result) { result = 0; return false; }
    public int CompareTo(int other) => 0;
    public bool Equals(int other) => false;
}

/// <summary>Represents a 64-bit signed integer.</summary>
public struct Int64 : IComparable<long>, IEquatable<long>
{
    public const long MaxValue = 9223372036854775807;
    public const long MinValue = -9223372036854775808;
    public static long Parse(string s) => 0;
    public static bool TryParse(string? s, out long result) { result = 0; return false; }
    public int CompareTo(long other) => 0;
    public bool Equals(long other) => false;
}

/// <summary>Represents a double-precision floating-point number.</summary>
public struct Double : IComparable<double>, IEquatable<double>
{
    public static double Parse(string s) => 0;
    public static bool TryParse(string? s, out double result) { result = 0; return false; }
    public static bool IsNaN(double d) => false;
    public int CompareTo(double other) => 0;
    public bool Equals(double other) => false;
}

/// <summary>Represents a decimal floating-point number.</summary>
public struct Decimal : IComparable<decimal>, IEquatable<decimal>
{
    public static decimal Parse(string s) => 0;
    public static bool TryParse(string? s, out decimal result) { result = 0; return false; }
    public int CompareTo(decimal other) => 0;
    public bool Equals(decimal other) => false;
}

/// <summary>Represents a Boolean (true or false) value.</summary>
public struct Boolean : IEquatable<bool>
{
    public static bool Parse(string value) => false;
    public static bool TryParse(string? value, out bool result) { result = false; return false; }
    public bool Equals(bool other) => false;
}

/// <summary>Represents a character as a UTF-16 code unit.</summary>
public struct Char : IEquatable<char>
{
    public static bool IsDigit(char c) => false;
    public static bool IsLetter(char c) => false;
    public static bool IsWhiteSpace(char c) => false;
    public bool Equals(char other) => false;
}

/// <summary>Represents an instant in time, typically expressed as a date and time of day.</summary>
public struct DateTime : IComparable<DateTime>, IEquatable<DateTime>
{
    public static DateTime Now { get; }
    public static DateTime UtcNow { get; }
    public int Year { get; }
    public int Month { get; }
    public int Day { get; }
    public DateTime AddDays(double value) => this;
    public DateTime AddHours(double value) => this;
    public static DateTime Parse(string s) => default;
    public static bool TryParse(string? s, out DateTime result) { result = default; return false; }
    public int CompareTo(DateTime other) => 0;
    public bool Equals(DateTime other) => false;
}

/// <summary>Represents a point in time, typically expressed as a date and time of day, relative to UTC.</summary>
public readonly struct DateTimeOffset : IComparable<DateTimeOffset>, IEquatable<DateTimeOffset>
{
    public static DateTimeOffset Now { get; }
    public static DateTimeOffset UtcNow { get; }
    public DateTime DateTime { get; }
    public DateTime UtcDateTime { get; }
    public TimeSpan Offset { get; }
    public long ToUnixTimeSeconds() => 0;
    public long ToUnixTimeMilliseconds() => 0;
    public static DateTimeOffset Parse(string input) => default;
    public static bool TryParse(string? input, out DateTimeOffset result) { result = default; return false; }
    public int CompareTo(DateTimeOffset other) => 0;
    public bool Equals(DateTimeOffset other) => false;
}

/// <summary>Represents dates with values ranging from January 1, 0001 Anno Domini (Common Era) through December 31, 9999 A.D.</summary>
public readonly struct DateOnly : IComparable<DateOnly>, IEquatable<DateOnly>
{
    public DateOnly(int year, int month, int day) { }
    public int Year { get; }
    public int Month { get; }
    public int Day { get; }
    public static DateOnly FromDateTime(DateTime dateTime) => default;
    public static DateOnly Parse(string s) => default;
    public static bool TryParse(string? s, out DateOnly result) { result = default; return false; }
    public int CompareTo(DateOnly other) => 0;
    public bool Equals(DateOnly other) => false;
}

/// <summary>Represents a time of day, as would be read from a clock, within the range 00:00:00 to 23:59:59.9999999.</summary>
public readonly struct TimeOnly : IComparable<TimeOnly>, IEquatable<TimeOnly>
{
    public TimeOnly(int hour, int minute, int second = 0) { }
    public int Hour { get; }
    public int Minute { get; }
    public int Second { get; }
    public static TimeOnly FromDateTime(DateTime dateTime) => default;
    public static TimeOnly Parse(string s) => default;
    public static bool TryParse(string? s, out TimeOnly result) { result = default; return false; }
    public int CompareTo(TimeOnly other) => 0;
    public bool Equals(TimeOnly other) => false;
}

/// <summary>Provides an abstraction for time introduced in .NET 8.</summary>
public abstract class TimeProvider
{
    public static TimeProvider System { get; }
    public virtual DateTimeOffset GetUtcNow() => default;
    public DateTimeOffset GetLocalNow() => default;
    public virtual long GetTimestamp() => 0;
    public TimeSpan GetElapsedTime(long startingTimestamp) => default;
}

/// <summary>Represents a pseudo-random number generator.</summary>
public class Random
{
    public static Random Shared { get; }
    public Random() { }
    public Random(int seed) { }
    public virtual int Next() => 0;
    public virtual int Next(int maxValue) => 0;
    public virtual int Next(int minValue, int maxValue) => 0;
    public virtual double NextDouble() => 0;
}

/// <summary>Provides information about, and means to manipulate, the current environment and platform.</summary>
public static class Environment
{
    public static string NewLine { get; }
    public static string CurrentDirectory { get; set; }
    public static string MachineName { get; }
    public static int ProcessorCount { get; }
    public static string? GetEnvironmentVariable(string variable) => null;
    public static void SetEnvironmentVariable(string variable, string? value) { }
    public static void Exit(int exitCode) { }
}

/// <summary>Converts a base data type to another base data type.</summary>
public static class Convert
{
    public static int ToInt32(object? value) => 0;
    public static long ToInt64(object? value) => 0;
    public static double ToDouble(object? value) => 0;
    public static bool ToBoolean(object? value) => false;
    public static string ToBase64String(byte[] inArray) => "";
    public static byte[] FromBase64String(string s) => Array.Empty<byte>();
}

/// <summary>Provides the base class for enumerations.</summary>
public abstract class Enum
{
    public static TEnum Parse<TEnum>(string value, bool ignoreCase = false) => default!;
    public static bool TryParse<TEnum>(string? value, out TEnum result) { result = default!; return false; }
    public static TEnum[] GetValues<TEnum>() => Array.Empty<TEnum>();
    public static string[] GetNames<TEnum>() => Array.Empty<string>();
}

public enum StringComparison { CurrentCulture, CurrentCultureIgnoreCase, InvariantCulture, InvariantCultureIgnoreCase, Ordinal, OrdinalIgnoreCase }

/// <summary>Represents a globally unique identifier (GUID).</summary>
public struct Guid : IEquatable<Guid>
{
    public static readonly Guid Empty;
    public static Guid NewGuid() => default;
    public static Guid CreateVersion7() => default;
    public static Guid Parse(string input) => default;
    public static bool TryParse(string? input, out Guid result) { result = default; return false; }
    public bool Equals(Guid other) => false;
}

/// <summary>Represents a time interval.</summary>
public struct TimeSpan : IComparable<TimeSpan>, IEquatable<TimeSpan>
{
    public static readonly TimeSpan Zero;
    public double TotalMilliseconds { get; }
    public double TotalSeconds { get; }
    public static TimeSpan FromSeconds(double value) => default;
    public static TimeSpan FromMilliseconds(double value) => default;
    public static TimeSpan FromMinutes(double value) => default;
    public int CompareTo(TimeSpan other) => 0;
    public bool Equals(TimeSpan other) => false;
}

public enum UriKind { RelativeOrAbsolute, Absolute, Relative }

/// <summary>Provides an object representation of a uniform resource identifier (URI) and easy access to the parts of the URI.</summary>
public class Uri : IEquatable<Uri>
{
    public static readonly string UriSchemeHttp = "http";
    public static readonly string UriSchemeHttps = "https";
    public static readonly string UriSchemeFile = "file";
    public Uri(string uriString) { }
    public Uri(string uriString, UriKind uriKind) { }
    public Uri(Uri baseUri, string? relativeUri) { }
    public string AbsoluteUri { get; }
    public string AbsolutePath { get; }
    public string Scheme { get; }
    public string Host { get; }
    public int Port { get; }
    public string PathAndQuery { get; }
    public string Query { get; }
    public string Fragment { get; }
    public string LocalPath { get; }
    public bool IsAbsoluteUri { get; }
    public bool IsFile { get; }
    public bool IsDefaultPort { get; }
    public static bool TryCreate(string? uriString, UriKind uriKind, out Uri? result) { result = null; return false; }
    public static bool TryCreate(Uri? baseUri, string? relativeUri, out Uri? result) { result = null; return false; }
    public static string EscapeDataString(string stringToEscape) => "";
    public static string UnescapeDataString(string stringToUnescape) => "";
    public bool Equals(Uri? other) => false;
}

/// <summary>Provides constants and static methods for trigonometric, logarithmic, and other common mathematical functions.</summary>
public static class Math
{
    public const double PI = 3.141592653589793;
    public const double E = 2.718281828459045;
    public static int Abs(int value) => 0;
    public static double Abs(double value) => 0;
    public static int Max(int val1, int val2) => 0;
    public static int Min(int val1, int val2) => 0;
    public static double Sqrt(double d) => 0;
    public static double Pow(double x, double y) => 0;
    public static double Round(double a) => 0;
}

/// <summary>Provides methods for creating, manipulating, searching, and sorting arrays.</summary>
public abstract class Array : System.Collections.Generic.IEnumerable<object>
{
    public int Length { get; }
    public long LongLength { get; }
    public int Rank { get; }
    public System.Collections.Generic.IEnumerator<object> GetEnumerator() => default!;
    public static T[] Empty<T>() => default!;
    public static void Sort<T>(T[] array) { }
    public static int IndexOf<T>(T[] array, T value) => -1;
}

/// <summary>Represents errors that occur during application execution.</summary>
public class Exception
{
    public Exception(string? message = null, Exception? innerException = null) { }
    public virtual string Message { get; }
    public virtual string? StackTrace { get; }
    public Exception? InnerException { get; }
}

public class ArgumentException : Exception { public ArgumentException(string? message = null, string? paramName = null) { } }
public class ArgumentNullException : ArgumentException
{
    public ArgumentNullException(string? paramName = null, string? message = null) { }
    public static void ThrowIfNull(object? argument, string? paramName = null) { }
}
public class InvalidOperationException : Exception { public InvalidOperationException(string? message = null) { } }
public class ArgumentOutOfRangeException : ArgumentException { public ArgumentOutOfRangeException(string? paramName = null, string? message = null) { } }
public class KeyNotFoundException : Exception { public KeyNotFoundException(string? message = null) { } }
public class OperationCanceledException : Exception { public OperationCanceledException(string? message = null) { } }
public class ObjectDisposedException : InvalidOperationException { public ObjectDisposedException(string? objectName) { } }
public class TimeoutException : Exception { public TimeoutException(string? message = null) { } }
public class NotImplementedException : Exception { public NotImplementedException(string? message = null) { } }
public class NotSupportedException : Exception { public NotSupportedException(string? message = null) { } }

/// <summary>Defines a mechanism for retrieving a service object.</summary>
public interface IServiceProvider
{
    object? GetService(Type serviceType);
}

/// <summary>Represents type declarations: class types, interface types, array types, value types, and enumeration types.</summary>
public abstract class Type
{
    public string Name { get; }
    public string? FullName { get; }
    public string? Namespace { get; }
}

/// <summary>Provides a mechanism for releasing unmanaged resources.</summary>
public interface IDisposable
{
    /// <summary>Performs application-defined tasks associated with freeing, releasing, or resetting unmanaged resources.</summary>
    void Dispose();
}

/// <summary>Provides a mechanism for releasing unmanaged resources asynchronously.</summary>
public interface IAsyncDisposable
{
    System.Threading.Tasks.ValueTask DisposeAsync();
}

public interface IComparable<in T> { int CompareTo(T? other); }
public interface IEquatable<T> { bool Equals(T? other); }

/// <summary>Marks the program elements that are no longer in use.</summary>
public sealed class ObsoleteAttribute : Attribute
{
    public ObsoleteAttribute(string? message = null, bool error = false) { }
}

public abstract class Attribute { }
public delegate void Action();
public delegate void Action<in T>(T obj);
public delegate void Action<in T1, in T2>(T1 arg1, T2 arg2);
public delegate TResult Func<out TResult>();
public delegate TResult Func<in T, out TResult>(T arg);
public delegate TResult Func<in T1, in T2, out TResult>(T1 arg1, T2 arg2);
public delegate bool Predicate<in T>(T obj);

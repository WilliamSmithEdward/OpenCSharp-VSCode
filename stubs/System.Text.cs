namespace System.Text
{
    /// <summary>Represents a mutable string of characters.</summary>
    public sealed class StringBuilder
    {
        public StringBuilder() { }
        public StringBuilder(string? value) { }
        public StringBuilder(int capacity) { }
        public int Length { get; set; }
        public StringBuilder Append(string? value) => this;
        public StringBuilder Append(char value) => this;
        public StringBuilder Append(object? value) => this;
        public StringBuilder AppendLine(string? value = null) => this;
        public StringBuilder Clear() => this;
        public override string ToString() => "";
    }

    /// <summary>Represents a character encoding.</summary>
    public abstract class Encoding
    {
        public static Encoding UTF8 { get; }
        public static Encoding ASCII { get; }
        public static Encoding Unicode { get; }
        public virtual byte[] GetBytes(string s) => System.Array.Empty<byte>();
        public virtual string GetString(byte[] bytes) => "";
    }
}

namespace System.Text.RegularExpressions
{
    /// <summary>Represents an immutable regular expression.</summary>
    public class Regex
    {
        public Regex(string pattern) { }
        public bool IsMatch(string input) => false;
        public Match Match(string input) => default!;
        public string Replace(string input, string replacement) => "";
        public static bool IsMatch(string input, string pattern) => false;
        public static string Replace(string input, string pattern, string replacement) => "";
    }

    public class Match
    {
        public bool Success { get; }
        public string Value { get; }
        public int Index { get; }
        public int Length { get; }
    }
}

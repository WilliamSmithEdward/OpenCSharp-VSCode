using System;
using System.Collections.Generic;

namespace SampleApp.Models;

/// <summary>Contract for anything that can be greeted.</summary>
public interface IGreetable
{
    /// <summary>Returns a greeting for the entity.</summary>
    string Greet(string prefix = "Hello");
}

/// <summary>Represents a user account in the system.</summary>
public class User : IGreetable
{
    /// <summary>Gets the user's unique identifier.</summary>
    public int Id { get; }

    /// <summary>Gets or sets the display name.</summary>
    public string Name { get; set; }

    /// <summary>Creates a new user.</summary>
    /// <param name="id">Numeric user identifier.</param>
    /// <param name="name">Display name of the user.</param>
    public User(int id, string name)
    {
        Id = id;
        Name = name;
    }

    /// <inheritdoc/>
    public virtual string Greet(string prefix = "Hello")
    {
        return $"{prefix}, {Name}!";
    }
}

/// <summary>An immutable order record.</summary>
public sealed record Order(int OrderId, User Customer, decimal Total);
